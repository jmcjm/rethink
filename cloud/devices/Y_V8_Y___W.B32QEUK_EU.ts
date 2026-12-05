import HADevice from './base'
import { Device as Thinq2Device } from '../thinq2/device'
import { type Connection } from '../homeassistant'
import { type Metadata } from '../thinq'
import { allowExtendedType } from '@/util/casting'
import AABBDevice from './aabb_device'
import { ERRORS, SOIL_LEVELS } from './washer_common'
import log from '@/util/logging'

// LG Y_V8_Y___W.B32QEUK front-load washer (EU unit), registered in place of the upstream handler
// of the same model. Upstream's table comes from a dial sweep of an FSR7A04PG and names the same
// course codes differently, so the two cannot share labels; its file stays untouched because
// Y_VB_Y___W.B32QEUK extends it.
// Protocol documentation: wiki Appliance:Y_V8_Y___W.B32QEUK.md — 53-byte status layout,
// 65/96/134/138-byte auxiliary packets, F024/F025/F026/F02A command formats.

// Labels of the status byte. Kept local and unchanged because Home Assistant automations and
// history depend on them; upstream dropped the shared table and renamed several of these.
export const STATES = [
    'Off',
    'Ready',
    'Paused',
    'Delayed',
    'Measuring',
    'Pre-wash',
    'Washing',
    'Rinsing',
    'Spinning',
    'Drying',
    'End',
    'Cooling',
    'Rinse hold',
    undefined,
    'Refreshing',
    'Steam softening',
    'Demo',
    undefined,
    'Error',
    'Auto DT Open Pause',
]

// Course map for this unit, confirmed 2026-10-31 by turning the dial through all thirteen
// positions in order and matching each code to its label and programme length (0x0c, Speed 14,
// reports 14 minutes). Labels follow this unit's panel. The codes agree with upstream's sweep of
// an FSR7A04PG.
export const COURSES: Record<number, string> = {
    0x01: 'Cotton',
    0x02: 'Synthetics',
    0x04: 'Eco 40-60',
    0x05: 'Bedding',
    0x07: 'Mixed',
    0x08: 'Sportswear',
    0x0c: 'Speed 14',
    0x12: 'Drum Clean',
    0x1b: 'Hand/Wool',
    0x20: 'Delicates', // the dial slot that also holds the downloaded course
    0x2d: 'Allergy', // steam auto-enabled
    0x31: 'TurboWash 39', // turboWash auto-enabled
    0x3a: 'AI Wash', // AIDD LED auto-enabled
    // Not dial positions: base courses of downloadable programmes, taken from upstream and not
    // verified on this unit.
    0x09: 'Silent Wash',
    0x0e: 'Rinse+Spin',
    0x17: 'Spin Only',
    0x30: 'Quick Drum Clean',
    0x3b: 'MicroPlastic Care',
}

// max is model-dependent; on this unit 0xFF selects 1400 rpm.
export const SPIN_RPM: Record<number, number> = {
    0x01: 0, // no spin (drain only)
    0x02: 400,
    0x03: 600,
    0x04: 700,
    0x05: 800,
    0x06: 900,
    0x07: 1000,
    0x08: 1100,
    0x09: 1200,
    0x0a: 1400,
}

export const TEMP_NAMES: Record<number, string> = {
    0x00: 'Not selected',
    0x01: 'Cold',
    0x02: '20',
    0x03: '30',
    0x04: '40',
    0x06: '60',
    0x07: '95',
}

// Downloadable courses installed via the ThinQ app (F025 with a CC id at inner[16]).
export const CC_NAMES: Record<number, string> = {
    0x36: 'Swimming Wear',
    0x3e: 'Single Garment',
    0x47: 'Baby Care',
    0x48: 'Hygiene',
    0x49: 'Small Load',
    0x4d: 'Cold Wash',
    0x7a: 'Spin',
    0x84: 'Silent Wash',
}

// Spin only is a downloadable course on base course 0x17. Confirmed on the unit 2026-11-01: it
// reports 14 minutes, or 1:55 if the set command also carries a temperature and a rinse.
const SPIN_ONLY_COURSE = 0x17
const SPIN_ONLY_CC = 0x7a
const SPIN_MAX_RPM = '1400'
// The start only takes effect once the washer has acted on the set command before it.
const SPIN_START_DELAY_MS = 1000

// soilWash code of Normal, what the dial sets for most courses and the app sends by default
const SOIL_NORMAL = 0x03

// What HA offers for the staged soil level: every SOIL_LEVELS label but 'Not selected'
const STAGE_SOIL_OPTIONS = SOIL_LEVELS.options.filter((o) => o !== 'Not selected')

// What a set or start sends for a staged value HA has not picked since the bridge started
const STAGE_DEFAULTS = { spin: '1000', temp: 'Cold', rinse: 'Normal', soil: 'Normal' } as const

// Programme options HA can stage, as bits of the options byte: F025 inner[13], F026 inner[11]
// and flags1 of the status record share the layout (upstream confirmed F026 steam from the app).
const STAGE_OPTIONS = {
    steam: { bit: 0x80, name: 'Steam', icon: 'mdi:kettle-steam' },
    turbo_wash: { bit: 0x01, name: 'TurboWash', icon: 'mdi:weather-windy' },
    pre_wash: { bit: 0x40, name: 'Pre-wash', icon: 'mdi:water-plus' },
    medic_rinse: { bit: 0x10, name: 'Medic rinse', icon: 'mdi:hospital-box' },
} as const
type StageOption = keyof typeof STAGE_OPTIONS

export interface F025Params {
    program_id: number
    spin: number
    temp: number
    rinse: number
    soil?: number // inner[5], soilWash (SOIL_LEVELS); Normal when left out
    flags_byte?: number // inner[13]: 01=turboWash 10=medicRinse 40=preWash 80=steam
    secondary?: number // inner[14]: secondary program parameter, preserve the byte the app emits
    cc?: number // inner[16]: downloadable course id
}

// F025 "set program without starting", 20-byte inner payload:
// F0 25 03 15 [program] [soil] [spin] [temp] [rinse] 00*4 [flags] [secondary] 00 [cc] 00 00 00
export function buildF025Set(p: F025Params): Buffer {
    const buf = Buffer.alloc(20)
    buf[0] = 0xf0
    buf[1] = 0x25
    buf[2] = 0x03
    buf[3] = 0x15
    buf[4] = p.program_id
    buf[5] = p.soil ?? SOIL_NORMAL
    buf[6] = p.spin
    buf[7] = p.temp
    buf[8] = p.rinse
    buf[13] = p.flags_byte ?? 0
    buf[14] = p.secondary ?? 0
    buf[16] = p.cc ?? 0
    return buf
}

export interface F026Params {
    program_id: number
    spin: number
    temp: number
    rinse: number
    soil?: number // inner[3], soilWash as in F025
    options?: number // inner[11], the option bits of F025's inner[13]
    // Hours until cycle END, 0-19, at inner[8].
    delay?: number
}

// F026 "start program", 18-byte inner payload. The washer has no bare "start current
// program" opcode here: the full program configuration is sent. Confirmed live on 2026-10-31:
// with the delay at inner[8] and 0x03 at inner[12] the unit reports Delayed and 3:00 reserved;
// with them one byte later it starts at once and ignores the delay.
export function buildF026Start(p: F026Params): Buffer {
    const buf = Buffer.alloc(18)
    buf[0] = 0xf0
    buf[1] = 0x26
    buf[2] = p.program_id
    buf[3] = p.soil ?? SOIL_NORMAL
    buf[4] = p.spin
    buf[5] = p.temp
    buf[6] = p.rinse
    buf[8] = p.delay ?? 0
    buf[11] = p.options ?? 0
    buf[12] = 0x03
    return buf
}

export function buildF02APowerToggle(): Buffer {
    return Buffer.from([0xf0, 0x2a, 0x01, 0x00])
}

export function buildF024TurnOff(): Buffer {
    return Buffer.from([0xf0, 0x24, 0x01, 0x01, 0x00])
}

export default class Device extends AABBDevice {
    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        // Ack every frame, as upstream does for this model: unacked, it has been seen repeating an
        // envelope ten times and then going silent.
        super(HA, thinq, true)
        this.setConfig(
            allowExtendedType({
                ...HADevice.config(meta, { name: 'LG Washer' }),
                components: {
                    power: {
                        platform: 'switch',
                        unique_id: '$deviceid-power',
                        state_topic: '$this/power',
                        command_topic: '$this/power/set',
                        name: '',
                        icon: 'mdi:washing-machine',
                    },
                    start: {
                        platform: 'button',
                        unique_id: '$deviceid-start',
                        command_topic: '$this/start/set',
                        payload_press: '',
                        name: 'Start',
                        icon: 'mdi:play-circle-outline',
                    },
                    pause: {
                        platform: 'button',
                        unique_id: '$deviceid-pause',
                        command_topic: '$this/pause/set',
                        payload_press: '',
                        name: 'Pause',
                        icon: 'mdi:pause-circle-outline',
                    },
                    status: {
                        platform: 'sensor',
                        unique_id: '$deviceid-status',
                        state_topic: '$this/status',
                        name: 'Status',
                        icon: 'mdi:state-machine',
                        device_class: 'enum',
                        options: STATES.filter((a) => a !== undefined),
                    },
                    error: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-error',
                        state_topic: '$this/error',
                        name: 'Error',
                        icon: 'mdi:check-circle',
                        device_class: 'problem',
                        entity_category: 'diagnostic',
                    },
                    error_message: {
                        platform: 'sensor',
                        unique_id: '$deviceid-error-message',
                        state_topic: '$this/error_message',
                        name: 'Error message',
                        icon: 'mdi:alert-circle-outline',
                        device_class: 'enum',
                        entity_category: 'diagnostic',
                        options: ERRORS.options,
                    },
                    course: {
                        platform: 'sensor',
                        unique_id: '$deviceid-course',
                        state_topic: '$this/course',
                        name: 'Course',
                        icon: 'mdi:pin-outline',
                    },
                    temp: {
                        platform: 'sensor',
                        unique_id: '$deviceid-temp',
                        state_topic: '$this/temp',
                        name: 'Temperature',
                        icon: 'mdi:thermometer',
                    },
                    spin: {
                        platform: 'sensor',
                        unique_id: '$deviceid-spin',
                        state_topic: '$this/spin',
                        name: 'Spin',
                        icon: 'mdi:autorenew',
                    },
                    soil: {
                        platform: 'sensor',
                        unique_id: '$deviceid-soil',
                        state_topic: '$this/soil',
                        name: 'Soil level',
                        icon: 'mdi:liquid-spot',
                    },
                    cycles: {
                        platform: 'sensor',
                        unique_id: '$deviceid-cycles',
                        state_topic: '$this/cycles',
                        name: 'Cycle count',
                        icon: 'mdi:counter',
                    },
                    remote_start: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-remote_start',
                        state_topic: '$this/remote_start',
                        name: 'Remote start',
                        icon: 'mdi:play-circle-outline',
                    },
                    door_lock: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-door_lock',
                        state_topic: '$this/door_lock',
                        name: 'Door lock',
                        device_class: 'lock',
                    },
                    child_lock: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-child_lock',
                        state_topic: '$this/child_lock',
                        name: 'Child lock',
                        icon: 'mdi:account-lock-outline',
                    },
                    energy: {
                        platform: 'sensor',
                        unique_id: '$deviceid-energy',
                        state_topic: '$this/energy',
                        name: 'Energy',
                        icon: 'mdi:lightning-bolt',
                        device_class: 'energy',
                        state_class: 'total_increasing',
                        unit_of_measurement: 'Wh',
                    },
                    initial_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-initial_time',
                        state_topic: '$this/initial_time',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                        name: 'Initial time',
                    },
                    remaining_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-remaining_time',
                        state_topic: '$this/remaining_time',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                        name: 'Remaining time',
                    },
                    // program option flags decoded from status bytes [29]/[30]/[31]
                    turbo_wash: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-turbo_wash',
                        state_topic: '$this/turbo_wash',
                        name: 'Turbo wash',
                        icon: 'mdi:weather-windy',
                    },
                    crease_care: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-crease_care',
                        state_topic: '$this/crease_care',
                        name: 'Crease care',
                        icon: 'mdi:iron-outline',
                    },
                    steam_softener: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-steam_softener',
                        state_topic: '$this/steam_softener',
                        name: 'Steam softener',
                        icon: 'mdi:heat-wave',
                    },
                    eco_hybrid: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-eco_hybrid',
                        state_topic: '$this/eco_hybrid',
                        name: 'Eco hybrid',
                        icon: 'mdi:leaf',
                    },
                    medic_rinse: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-medic_rinse',
                        state_topic: '$this/medic_rinse',
                        name: 'Medic rinse',
                        icon: 'mdi:water-plus-outline',
                    },
                    rinse_spin: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-rinse_spin',
                        state_topic: '$this/rinse_spin',
                        name: 'Rinse+spin',
                        icon: 'mdi:rotate-right',
                    },
                    pre_wash: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-pre_wash',
                        state_topic: '$this/pre_wash',
                        name: 'Pre-wash',
                        icon: 'mdi:water-outline',
                    },
                    steam: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-steam',
                        state_topic: '$this/steam',
                        name: 'Steam',
                        icon: 'mdi:heat-wave',
                    },
                    wrinkle_care: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-wrinkle_care',
                        state_topic: '$this/wrinkle_care',
                        name: 'Wrinkle care',
                        icon: 'mdi:tshirt-crew-outline',
                    },
                    aidd_led: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-aidd_led',
                        state_topic: '$this/aidd_led',
                        name: 'AIDD LED',
                        icon: 'mdi:led-on',
                        entity_category: 'diagnostic',
                    },
                    downloaded_course: {
                        platform: 'sensor',
                        unique_id: '$deviceid-downloaded_course',
                        state_topic: '$this/downloaded_course',
                        name: 'Downloaded course',
                        icon: 'mdi:download-circle-outline',
                        entity_category: 'diagnostic',
                    },
                    // 65-byte packet
                    model_name: {
                        platform: 'sensor',
                        unique_id: '$deviceid-model_name',
                        state_topic: '$this/model_name',
                        name: 'Model name',
                        icon: 'mdi:tag-outline',
                        entity_category: 'diagnostic',
                    },
                    // 96-byte packet, staged program echo at inner[62..67]/[77]
                    staged_program_raw: {
                        platform: 'sensor',
                        unique_id: '$deviceid-staged_program_raw',
                        state_topic: '$this/staged_program_raw',
                        name: 'Staged program (raw)',
                        icon: 'mdi:code-braces',
                        entity_category: 'diagnostic',
                    },
                    staged_cc: {
                        platform: 'sensor',
                        unique_id: '$deviceid-staged_cc',
                        state_topic: '$this/staged_cc',
                        name: 'Staged downloadable course',
                        icon: 'mdi:download-circle-outline',
                        entity_category: 'diagnostic',
                    },
                    // 134/138-byte diagnostic packets
                    cycles_lifetime: {
                        platform: 'sensor',
                        unique_id: '$deviceid-cycles_lifetime',
                        state_topic: '$this/cycles_lifetime',
                        state_class: 'total_increasing',
                        name: 'Lifetime cycles',
                        icon: 'mdi:counter',
                        entity_category: 'diagnostic',
                    },
                    energy_cumulative: {
                        platform: 'sensor',
                        unique_id: '$deviceid-energy_cumulative',
                        state_topic: '$this/energy_cumulative',
                        device_class: 'energy',
                        state_class: 'total_increasing',
                        unit_of_measurement: 'Wh',
                        name: 'Cumulative energy',
                        entity_category: 'diagnostic',
                    },
                    sensor_temps_raw: {
                        platform: 'sensor',
                        unique_id: '$deviceid-sensor_temps_raw',
                        state_topic: '$this/sensor_temps_raw',
                        name: 'Sensor temperatures (raw hex)',
                        icon: 'mdi:thermometer-lines',
                        entity_category: 'diagnostic',
                    },
                    // remote program staging: pick program/spin/temp/rinse/delay in HA,
                    // then push it with the set/start buttons below
                    stage_program: {
                        platform: 'select',
                        unique_id: '$deviceid-stage_program',
                        state_topic: '$this/stage_program',
                        command_topic: '$this/stage_program/set',
                        name: 'Staged: Program',
                        icon: 'mdi:format-list-bulleted',
                        options: Object.values(COURSES),
                    },
                    stage_spin: {
                        platform: 'select',
                        unique_id: '$deviceid-stage_spin',
                        state_topic: '$this/stage_spin',
                        command_topic: '$this/stage_spin/set',
                        name: 'Staged: Spin',
                        icon: 'mdi:autorenew',
                        options: ['No spin', '400', '600', '700', '800', '900', '1000', '1100', '1200', '1400', 'max'],
                    },
                    stage_temp: {
                        platform: 'select',
                        unique_id: '$deviceid-stage_temp',
                        state_topic: '$this/stage_temp',
                        command_topic: '$this/stage_temp/set',
                        name: 'Staged: Temperature',
                        icon: 'mdi:thermometer',
                        options: ['Cold', '20', '30', '40', '60', '95'],
                    },
                    stage_rinse: {
                        platform: 'select',
                        unique_id: '$deviceid-stage_rinse',
                        state_topic: '$this/stage_rinse',
                        command_topic: '$this/stage_rinse/set',
                        name: 'Staged: Rinse',
                        icon: 'mdi:water-sync',
                        options: ['Normal', 'Rinse+'],
                    },
                    stage_soil: {
                        platform: 'select',
                        unique_id: '$deviceid-stage_soil',
                        state_topic: '$this/stage_soil',
                        command_topic: '$this/stage_soil/set',
                        name: 'Staged: Soil level',
                        icon: 'mdi:liquid-spot',
                        options: STAGE_SOIL_OPTIONS,
                    },
                    ...Object.fromEntries(
                        Object.entries(STAGE_OPTIONS).map(([key, o]) => [
                            `stage_${key}`,
                            {
                                platform: 'switch',
                                unique_id: `$deviceid-stage_${key}`,
                                state_topic: `$this/stage_${key}`,
                                command_topic: `$this/stage_${key}/set`,
                                name: `Staged: ${o.name}`,
                                icon: o.icon,
                            },
                        ]),
                    ),
                    stage_delay: {
                        platform: 'number',
                        unique_id: '$deviceid-stage_delay',
                        state_topic: '$this/stage_delay',
                        command_topic: '$this/stage_delay/set',
                        name: 'Staged: Delay (h)',
                        icon: 'mdi:timer-outline',
                        min: 0,
                        max: 19,
                        step: 1,
                    },
                    stage_cc: {
                        platform: 'text',
                        unique_id: '$deviceid-stage_cc',
                        state_topic: '$this/stage_cc',
                        command_topic: '$this/stage_cc/set',
                        name: 'Staged: Course CC (hex)',
                        icon: 'mdi:code-tags',
                        pattern: '^[0-9a-fA-F]{0,2}$',
                    },
                    set_program: {
                        platform: 'button',
                        unique_id: '$deviceid-set_program',
                        command_topic: '$this/set_program/set',
                        payload_press: '',
                        name: 'Set staged program',
                        icon: 'mdi:upload-outline',
                    },
                    start_program: {
                        platform: 'button',
                        unique_id: '$deviceid-start_program',
                        command_topic: '$this/start_program/set',
                        payload_press: '',
                        name: 'Start staged program',
                        icon: 'mdi:play-box-outline',
                    },
                    run_spin: {
                        platform: 'button',
                        unique_id: '$deviceid-run_spin',
                        command_topic: '$this/run_spin/set',
                        payload_press: '',
                        name: 'Run spin',
                        icon: 'mdi:rotate-right',
                    },
                    power_toggle: {
                        platform: 'button',
                        unique_id: '$deviceid-power_toggle',
                        command_topic: '$this/power_toggle/set',
                        payload_press: '',
                        name: 'Power toggle',
                        icon: 'mdi:power-cycle',
                    },
                    raw_send: {
                        platform: 'text',
                        unique_id: '$deviceid-raw_send',
                        command_topic: '$this/raw_send/set',
                        name: 'Raw hex send',
                        icon: 'mdi:console',
                        pattern: '^[0-9a-fA-F]{8,400}$',
                    },
                },
            }),
        )
    }

    private staged: {
        program?: string
        spin?: string
        temp?: string
        rinse?: string
        soil?: string
        cc?: string
        delay?: number
    } = {}

    private stagedOptions = new Set<StageOption>()

    start() {
        // this is only *slightly* different to the init string for the fridge
        this.send(Buffer.from('F0ED1121010000001800', 'hex'))
        // The staged values live only in this instance, so a restart forgets them while HA keeps
        // showing the retained selections from before it - and set/start then send nothing, as no
        // program is staged. Publish what is actually held: no program, the defaults for the rest.
        const s = this.staged
        this.publishProperty('stage_program', s.program)
        this.publishProperty('stage_spin', s.spin ?? STAGE_DEFAULTS.spin)
        this.publishProperty('stage_temp', s.temp ?? STAGE_DEFAULTS.temp)
        this.publishProperty('stage_rinse', s.rinse ?? STAGE_DEFAULTS.rinse)
        this.publishProperty('stage_soil', s.soil ?? STAGE_DEFAULTS.soil)
        this.publishProperty('stage_delay', s.delay ?? 0)
        this.publishProperty('stage_cc', s.cc ?? '')
        for (const key of Object.keys(STAGE_OPTIONS)) {
            this.publishProperty(`stage_${key}`, this.stagedOptions.has(key as StageOption) ? 'ON' : 'OFF')
        }
    }

    processAABB(buf: Buffer) {
        if (buf.length < 4 || buf[0] != 0x20 || buf[1] != 0x0a) return

        // inner[3] discriminates the packet type (0x39/0x41/0x60/0x86/0x8a for the
        // 53/65/96/134/138-byte packets respectively, named after their raw lengths)
        switch (buf[3]) {
            case 0x39:
                if (buf.length >= 53) this.parseStatus(buf)
                return
            case 0x41:
                if (buf.length >= 61) this.parseModelInfo(buf)
                return
            case 0x60:
                if (buf.length >= 92) {
                    // A 0xec pair of 39-byte records, previous then current, and how the appliance
                    // reports nearly every state change; 0xeb on its own is rare. Skipping the
                    // previous record leaves the current one at the offsets parseStatus expects.
                    if (buf[10] === 0xec) this.parseStatus(buf.subarray(39))
                    this.parseStagedEcho(buf)
                }
                return
            case 0x86:
                if (buf.length >= 130) this.parseCounters(buf)
                return
            case 0x8a:
                if (buf.length >= 134) this.parseDiagnostics(buf)
                return
            default:
                log('status', `B32QEUK unknown packet len=${buf.length} type=0x${buf[3]?.toString(16)}`)
        }
    }

    // 53-byte status packet — the primary state report
    parseStatus(buf: Buffer) {
        const status = buf[15]
        const time_remain = buf[16] * 60 + buf[17]
        const time_initial = buf[18] * 60 + buf[19]
        const course = buf[20]
        const error = buf[21]
        const soil = buf[22] // soilWash; the dial sets it per course, Drum Clean reads Normal
        const spin = buf[23]
        const temp = buf[24]
        const flags1 = buf[29] // 01=turboWash 02=creaseCare 04=steamSoftener 08=ecoHybrid 10=medicRinse 20=rinseSpin 40=preWash 80=steam
        const flags2 = buf[30] // 01=initialBit 02=remoteStart 20=wrinkleCare 40=doorLock 80=childLock
        const flags3 = buf[31] // 01=AIDDLed
        const cycles = buf[36]
        const downloadedCC = buf[38]
        const energy = buf[43] * 256 + buf[44] // per-cycle Wh, resets to 0 at cycle start

        this.publishProperty('power', status > 0 ? 'ON' : 'OFF')
        this.publishProperty('error_message', ERRORS.map(error) ?? 'unknown') // publish message before set error state
        this.publishProperty('error', error ? 'ON' : 'OFF')
        this.publishProperty('status', STATES[status] ?? 'unknown')
        this.publishProperty('course', course ? (COURSES[course] ?? `unknown (0x${course.toString(16)})`) : 'None')
        this.publishProperty('spin', spin === 0xff ? 'max' : spin === 0 ? 'Not selected' : (SPIN_RPM[spin] ?? spin))
        this.publishProperty('temp', TEMP_NAMES[temp] ?? `unknown (0x${temp.toString(16)})`)
        this.publishProperty('soil', SOIL_LEVELS.map(soil) ?? `unknown (0x${soil.toString(16)})`)
        this.publishProperty('cycles', cycles)
        this.publishProperty('remote_start', flags2 & 0x02 ? 'ON' : 'OFF')
        this.publishProperty('door_lock', !(flags2 & 0x40) ? 'ON' : 'OFF') // inverted logic, off=locked
        this.publishProperty('child_lock', flags2 & 0x80 ? 'ON' : 'OFF')
        this.publishProperty('wrinkle_care', flags2 & 0x20 ? 'ON' : 'OFF')
        this.publishProperty('turbo_wash', flags1 & 0x01 ? 'ON' : 'OFF')
        this.publishProperty('crease_care', flags1 & 0x02 ? 'ON' : 'OFF')
        this.publishProperty('steam_softener', flags1 & 0x04 ? 'ON' : 'OFF')
        this.publishProperty('eco_hybrid', flags1 & 0x08 ? 'ON' : 'OFF')
        this.publishProperty('medic_rinse', flags1 & 0x10 ? 'ON' : 'OFF')
        this.publishProperty('rinse_spin', flags1 & 0x20 ? 'ON' : 'OFF')
        this.publishProperty('pre_wash', flags1 & 0x40 ? 'ON' : 'OFF')
        this.publishProperty('steam', flags1 & 0x80 ? 'ON' : 'OFF')
        this.publishProperty('aidd_led', flags3 & 0x01 ? 'ON' : 'OFF')
        this.publishProperty(
            'downloaded_course',
            downloadedCC ? (CC_NAMES[downloadedCC] ?? `unknown (0x${downloadedCC.toString(16)})`) : 'None',
        )
        this.publishProperty('initial_time', time_initial)
        this.publishProperty('remaining_time', time_remain)
        this.publishProperty('energy', energy)
    }

    // 65-byte packet: model name + parameter flag
    parseModelInfo(buf: Buffer) {
        const modelName = buf.subarray(23, 41).toString('ascii').replace(/\0+$/, '')
        if (modelName) this.publishProperty('model_name', modelName)
    }

    // 96-byte packet: staged program echo at inner[62..67], CC at inner[77].
    // inner[62] semantics are only partially understood (it lags F025 and is NOT the
    // same id space as the 53-byte course field) — exposed raw for diagnostics.
    parseStagedEcho(buf: Buffer) {
        const prog = buf[62]
        const spin = buf[65]
        const temp = buf[66]
        const rinse = buf[67]
        const cc = buf[77]
        this.publishProperty(
            'staged_program_raw',
            `prog=0x${prog.toString(16).padStart(2, '0')} spin=0x${spin.toString(16).padStart(2, '0')} ` +
                `temp=0x${temp.toString(16).padStart(2, '0')} rinse=0x${rinse.toString(16).padStart(2, '0')}`,
        )
        this.publishProperty('staged_cc', cc ? (CC_NAMES[cc] ?? `unknown (0x${cc.toString(16)})`) : 'None')
    }

    // 134-byte packet: statistics counters (partially decoded)
    parseCounters(buf: Buffer) {
        // wiki documents these at raw offsets 28/29-30; inner offsets are 2 lower
        void buf[26] // counter observed at 0x82=130, semantics unknown — not published yet
        void ((buf[27] << 8) | buf[28])
    }

    // 138-byte packet: live diagnostics
    parseDiagnostics(buf: Buffer) {
        // wiki documents raw offsets 33-42 (temps), 91-92 (cumulative Wh), 120 (cycles);
        // inner offsets are 2 lower
        const temps = buf.subarray(31, 41)
        const cumulativeEnergy = (buf[89] << 8) | buf[90]
        const lifetimeCycles = buf[118]

        this.publishProperty('sensor_temps_raw', temps.toString('hex'))
        this.publishProperty('cycles_lifetime', lifetimeCycles)
        if (cumulativeEnergy) this.publishProperty('energy_cumulative', cumulativeEnergy)
    }

    private programNameToId(name: string): number | undefined {
        for (const [id, n] of Object.entries(COURSES)) {
            if (n === name) return Number(id)
        }
        return undefined
    }

    private spinNameToByte(s: string): number {
        if (s === 'No spin') return 0x01
        if (s === 'max') return 0xff
        const rpm = Number(s)
        for (const [b, r] of Object.entries(SPIN_RPM)) {
            if (r === rpm) return Number(b)
        }
        return 0x07
    }

    private tempNameToByte(s: string): number {
        for (const [b, t] of Object.entries(TEMP_NAMES)) {
            if (t === s) return Number(b)
        }
        return 0x01
    }

    private stagedParams() {
        const s = this.staged
        if (!s.program) return undefined
        const program_id = this.programNameToId(s.program)
        if (program_id === undefined) return undefined
        if (program_id === SPIN_ONLY_COURSE) return this.spinParams()
        return {
            program_id,
            spin: this.spinNameToByte(s.spin ?? STAGE_DEFAULTS.spin),
            temp: this.tempNameToByte(s.temp ?? STAGE_DEFAULTS.temp),
            rinse: (s.rinse ?? STAGE_DEFAULTS.rinse) === 'Rinse+' ? 0x02 : 0x01,
            soil: SOIL_LEVELS.unmap(s.soil ?? STAGE_DEFAULTS.soil) ?? SOIL_NORMAL,
            options: [...this.stagedOptions].reduce((acc, k) => acc | STAGE_OPTIONS[k].bit, 0),
            cc: s.cc ? parseInt(s.cc, 16) : 0,
        }
    }

    private spinParams() {
        return {
            program_id: SPIN_ONLY_COURSE,
            spin: this.spinNameToByte(this.staged.spin ?? SPIN_MAX_RPM),
            temp: 0,
            rinse: 0,
            cc: SPIN_ONLY_CC,
        }
    }

    private runSpin() {
        this.send(buildF025Set(this.spinParams()))
        setTimeout(() => this.send(Buffer.from('F024050100', 'hex')), SPIN_START_DELAY_MS)
    }

    setProperty(prop: string, mqttValue: string) {
        if (prop === 'power') {
            if (mqttValue === 'ON') {
                this.send(buildF02APowerToggle())
            } else if (mqttValue === 'OFF') {
                this.send(buildF024TurnOff())
            }
            return
        }

        if (prop === 'pause') {
            this.send(Buffer.from('F024040100', 'hex'))
            return
        }
        if (prop === 'start') {
            this.send(Buffer.from(mqttValue || 'F024050100', 'hex'))
            return
        }
        if (prop === 'power_toggle') {
            this.send(buildF02APowerToggle())
            return
        }

        // staged values — cache and echo to the state topic so the HA UI reflects the selection
        if (prop.startsWith('stage_')) {
            const option = prop.slice('stage_'.length)
            if (option in STAGE_OPTIONS) {
                if (mqttValue === 'ON') this.stagedOptions.add(option as StageOption)
                else this.stagedOptions.delete(option as StageOption)
                this.HA.publishProperty(this.id, prop, mqttValue === 'ON' ? 'ON' : 'OFF')
                return
            }
            const key = prop.slice('stage_'.length) as keyof typeof this.staged
            if (key === 'delay') this.staged.delay = Number(mqttValue)
            else this.staged[key] = mqttValue
            this.HA.publishProperty(this.id, prop, mqttValue)
            return
        }

        if (prop === 'set_program') {
            const params = this.stagedParams()
            if (!params) log('status', 'B32QEUK set_program ignored: no program staged')
            if (params) this.send(buildF025Set({ ...params, flags_byte: 'options' in params ? params.options : 0 }))
            return
        }
        if (prop === 'start_program') {
            const params = this.stagedParams()
            if (!params) log('status', 'B32QEUK start_program ignored: no program staged')
            if (params?.program_id === SPIN_ONLY_COURSE) this.runSpin()
            else if (params) this.send(buildF026Start({ ...params, delay: this.staged.delay ?? 0 }))
            return
        }
        if (prop === 'run_spin') {
            this.runSpin()
            return
        }

        if (prop === 'raw_send') {
            const hexStr = mqttValue.replace(/\s+/g, '')
            if (!/^[0-9a-fA-F]{8,}$/.test(hexStr) || hexStr.length % 2 !== 0) return
            const packet = Buffer.from(hexStr, 'hex')
            if (packet[0] !== 0xaa || packet[packet.length - 1] !== 0xbb) return
            let sum = 0
            for (let i = 0; i < packet.length - 2; i++) sum += packet[i]
            if (((sum & 0xff) ^ 0x55) !== packet[packet.length - 2]) return
            this.send_packet(packet)
            return
        }
    }
}
