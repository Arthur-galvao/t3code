import type { ThemeColors, ThemeDefinition } from "./themePalettes.ts";

const EVENT_HORIZON_COLORS: ThemeColors = {
  accent: "#ffb770",
  accentForeground: "#231308",
  accentSurface: "#33231a",
  accentSurfaceForeground: "#ffe9d3",
  border: "#24262f",
  canvas: "#05060a",
  chrome: "#05060a",
  codeBackground: "#07080d",
  codeForeground: "#ebe8e4",
  error: "#ff7a70",
  errorForeground: "#ffaaa2",
  errorSurface: "#35171a",
  focus: "#ffc48a",
  iconMuted: "#aeb0bd",
  input: "#30323e",
  messageAction: "#ffb770",
  messageActionForeground: "#231308",
  messageActionHover: "#ffcb96",
  messageForeground: "#f6f2ed",
  messageSurface: "#25242c",
  muted: "#16171f",
  mutedForeground: "#adafbb",
  placeholder: "#9b9eac",
  searchMatchActiveBackground: "#ffb770",
  searchMatchActiveForeground: "#231308",
  searchMatchBackground: "#563819",
  searchMatchForeground: "#ffeeda",
  secondary: "#1c1e28",
  secondaryForeground: "#eceaf0",
  secondaryLabel: "#b4b6c2",
  sidebar: "#0a0b11",
  sidebarBorder: "#1c1e27",
  sidebarControlSurface: "#161720",
  sidebarForeground: "#efedf0",
  sidebarMutedForeground: "#a8aab7",
  sidebarRowActive: "#241f20",
  sidebarRowHover: "#16171f",
  sidebarRowSelected: "#2c2422",
  surface: "#0d0e15",
  surfaceOverlay: "#171822",
  surfaceRaised: "#12131b",
  terminalBackground: "#06070b",
  terminalCursor: "#ffb770",
  terminalForeground: "#e9e7e6",
  terminalScrollbar: "#2a2c37",
  terminalScrollbarHover: "#4a4d5c",
  terminalSelection: "#47301d",
  text: "#f0eeec",
  textMuted: "#adafbb",
  toolbar: "#0a0b11",
  toolbarBorder: "#24262f",
  toolbarControl: "#14151d",
  toolbarControlForeground: "#eceaf0",
  toolbarControlHover: "#20222c",
  toolbarForeground: "#f0eeec",
  update: "#9ec0ff",
  updateForeground: "#dce8ff",
  updateSurface: "#18223a",
  warning: "#ffd166",
  warningForeground: "#ffe2a0",
  warningSurface: "#352a12",
};

/**
 * The fork's default theme. Space stays dark in both appearances, so light mode uses the same
 * palette. `EventHorizonBackdrop` paints the live black hole that this CSS places.
 */
export const EVENT_HORIZON_THEME: ThemeDefinition = {
  id: "event-horizon",
  label: "Event Horizon",
  appearance: "dark",
  colors: EVENT_HORIZON_COLORS,
  variants: { light: EVENT_HORIZON_COLORS },
  css: `
@property --eh-angle{syntax:"<angle>";inherits:false;initial-value:0deg}
@property --eh-lit{syntax:"<percentage>";inherits:false;initial-value:0%}
:root{
  --eh-out:cubic-bezier(.16,1,.3,1);--eh-camera:cubic-bezier(.65,0,.15,1);
  --eh-spring:linear(0,.36 12%,.86 26%,1.06 38%,1.09 46%,1.03 62%,.995 78%,1);
  --eh-photon:255 183 112;--eh-hot:255 236 212;--eh-ice:158 192 255;--eh-void:5 6 10;--eh-glass:13 14 21;
}

/* ───────── the scene ───────── */
[data-slot="sidebar-wrapper"]{
  position:relative;isolation:isolate;
  background:
    radial-gradient(70% 60% at 12% 4%,rgb(46 66 128/.20),transparent 70%),
    radial-gradient(60% 55% at 96% 22%,rgb(38 92 116/.13),transparent 70%),
    radial-gradient(90% 60% at 60% 112%,rgb(150 70 24/.16),transparent 70%),
    url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='860' height='860'%3E%3Ccircle cx='281' cy='134' r='0.53' fill='%23fff' opacity='0.73'/%3E%3Ccircle cx='86' cy='500' r='0.84' fill='%23fff' opacity='0.46'/%3E%3Ccircle cx='374' cy='65' r='0.35' fill='%23ffd0a0' opacity='0.28'/%3E%3Ccircle cx='486' cy='809' r='0.51' fill='%23cfe0ff' opacity='0.79'/%3E%3Ccircle cx='495' cy='342' r='0.95' fill='%23fff' opacity='0.76'/%3E%3Ccircle cx='119' cy='361' r='0.45' fill='%23cfe0ff' opacity='0.44'/%3E%3Ccircle cx='698' cy='159' r='0.48' fill='%23a9c8ff' opacity='0.39'/%3E%3Ccircle cx='89' cy='610' r='0.47' fill='%23cfe0ff' opacity='0.4'/%3E%3Ccircle cx='583' cy='369' r='0.37' fill='%23cfe0ff' opacity='0.72'/%3E%3Ccircle cx='313' cy='217' r='0.35' fill='%23fff' opacity='0.29'/%3E%3Ccircle cx='261' cy='426' r='0.38' fill='%23ffd0a0' opacity='0.4'/%3E%3Ccircle cx='837' cy='106' r='0.4' fill='%23ffe3c4' opacity='0.34'/%3E%3Ccircle cx='421' cy='39' r='0.54' fill='%23cfe0ff' opacity='0.61'/%3E%3Ccircle cx='748' cy='272' r='0.57' fill='%23cfe0ff' opacity='0.58'/%3E%3Ccircle cx='682' cy='64' r='0.35' fill='%23ffe3c4' opacity='0.49'/%3E%3Ccircle cx='569' cy='57' r='0.57' fill='%23a9c8ff' opacity='0.63'/%3E%3Ccircle cx='584' cy='384' r='0.59' fill='%23a9c8ff' opacity='0.52'/%3E%3Ccircle cx='804' cy='307' r='0.5' fill='%23ffd0a0' opacity='0.34'/%3E%3Ccircle cx='657' cy='116' r='0.36' fill='%23ffd0a0' opacity='0.71'/%3E%3Ccircle cx='427' cy='147' r='0.39' fill='%23ffe3c4' opacity='0.71'/%3E%3Ccircle cx='701' cy='739' r='0.36' fill='%23ffd0a0' opacity='0.75'/%3E%3Ccircle cx='585' cy='329' r='0.36' fill='%23fff' opacity='0.34'/%3E%3Ccircle cx='203' cy='204' r='0.42' fill='%23cfe0ff' opacity='0.37'/%3E%3Ccircle cx='245' cy='130' r='0.45' fill='%23cfe0ff' opacity='0.57'/%3E%3Ccircle cx='814' cy='592' r='0.44' fill='%23cfe0ff' opacity='0.61'/%3E%3Ccircle cx='633' cy='393' r='0.78' fill='%23a9c8ff' opacity='0.81'/%3E%3Ccircle cx='339' cy='344' r='0.35' fill='%23a9c8ff' opacity='0.45'/%3E%3Ccircle cx='168' cy='841' r='0.41' fill='%23fff' opacity='0.44'/%3E%3Ccircle cx='51' cy='6' r='0.35' fill='%23fff' opacity='0.73'/%3E%3Ccircle cx='526' cy='66' r='0.36' fill='%23ffd0a0' opacity='0.33'/%3E%3Ccircle cx='220' cy='301' r='0.38' fill='%23fff' opacity='0.32'/%3E%3Ccircle cx='420' cy='835' r='0.42' fill='%23ffe3c4' opacity='0.32'/%3E%3Ccircle cx='93' cy='297' r='0.36' fill='%23a9c8ff' opacity='0.34'/%3E%3Ccircle cx='26' cy='812' r='0.45' fill='%23fff' opacity='0.63'/%3E%3Ccircle cx='781' cy='649' r='0.37' fill='%23a9c8ff' opacity='0.69'/%3E%3Ccircle cx='596' cy='227' r='0.38' fill='%23fff' opacity='0.44'/%3E%3Ccircle cx='195' cy='465' r='0.43' fill='%23a9c8ff' opacity='0.39'/%3E%3Ccircle cx='694' cy='841' r='0.75' fill='%23fff' opacity='0.81'/%3E%3Ccircle cx='633' cy='198' r='0.44' fill='%23ffe3c4' opacity='0.65'/%3E%3Ccircle cx='845' cy='676' r='0.42' fill='%23fff' opacity='0.62'/%3E%3Ccircle cx='817' cy='385' r='0.88' fill='%23ffe3c4' opacity='0.93'/%3E%3Ccircle cx='315' cy='193' r='0.36' fill='%23fff' opacity='0.42'/%3E%3Ccircle cx='415' cy='841' r='0.5' fill='%23fff' opacity='0.55'/%3E%3Ccircle cx='560' cy='684' r='0.35' fill='%23a9c8ff' opacity='0.31'/%3E%3Ccircle cx='335' cy='609' r='0.36' fill='%23fff' opacity='0.47'/%3E%3Ccircle cx='545' cy='80' r='0.9' fill='%23a9c8ff' opacity='0.66'/%3E%3Ccircle cx='346' cy='809' r='0.6' fill='%23fff' opacity='0.84'/%3E%3Ccircle cx='29' cy='507' r='0.42' fill='%23a9c8ff' opacity='0.35'/%3E%3Ccircle cx='707' cy='837' r='0.53' fill='%23ffe3c4' opacity='0.4'/%3E%3Ccircle cx='471' cy='24' r='0.68' fill='%23a9c8ff' opacity='0.7'/%3E%3Ccircle cx='453' cy='798' r='0.4' fill='%23fff' opacity='0.68'/%3E%3Ccircle cx='185' cy='220' r='0.37' fill='%23fff' opacity='0.64'/%3E%3Ccircle cx='282' cy='468' r='0.73' fill='%23fff' opacity='0.85'/%3E%3Ccircle cx='306' cy='395' r='0.48' fill='%23cfe0ff' opacity='0.51'/%3E%3Ccircle cx='784' cy='431' r='0.45' fill='%23cfe0ff' opacity='0.54'/%3E%3Ccircle cx='746' cy='664' r='0.5' fill='%23fff' opacity='0.39'/%3E%3Ccircle cx='408' cy='621' r='0.46' fill='%23ffe3c4' opacity='0.63'/%3E%3Ccircle cx='456' cy='415' r='0.65' fill='%23cfe0ff' opacity='0.4'/%3E%3Ccircle cx='168' cy='42' r='0.35' fill='%23ffd0a0' opacity='0.53'/%3E%3Ccircle cx='650' cy='780' r='0.41' fill='%23cfe0ff' opacity='0.76'/%3E%3Ccircle cx='520' cy='175' r='0.36' fill='%23cfe0ff' opacity='0.52'/%3E%3Ccircle cx='411' cy='804' r='0.57' fill='%23ffe3c4' opacity='0.8'/%3E%3Ccircle cx='763' cy='178' r='0.41' fill='%23ffd0a0' opacity='0.33'/%3E%3Ccircle cx='381' cy='68' r='0.36' fill='%23fff' opacity='0.36'/%3E%3Ccircle cx='263' cy='110' r='0.65' fill='%23a9c8ff' opacity='0.69'/%3E%3Ccircle cx='317' cy='221' r='0.35' fill='%23ffd0a0' opacity='0.36'/%3E%3Ccircle cx='814' cy='344' r='0.43' fill='%23a9c8ff' opacity='0.7'/%3E%3Ccircle cx='143' cy='372' r='0.44' fill='%23ffe3c4' opacity='0.49'/%3E%3Ccircle cx='308' cy='84' r='0.38' fill='%23ffe3c4' opacity='0.54'/%3E%3Ccircle cx='380' cy='21' r='0.37' fill='%23cfe0ff' opacity='0.41'/%3E%3Ccircle cx='821' cy='102' r='0.85' fill='%23fff' opacity='0.93'/%3E%3Ccircle cx='95' cy='231' r='0.35' fill='%23fff' opacity='0.39'/%3E%3Ccircle cx='116' cy='364' r='0.84' fill='%23ffe3c4' opacity='0.64'/%3E%3Ccircle cx='461' cy='443' r='0.43' fill='%23ffe3c4' opacity='0.32'/%3E%3Ccircle cx='55' cy='590' r='0.4' fill='%23fff' opacity='0.4'/%3E%3Ccircle cx='20' cy='81' r='0.36' fill='%23cfe0ff' opacity='0.68'/%3E%3Ccircle cx='62' cy='738' r='0.41' fill='%23ffe3c4' opacity='0.77'/%3E%3Ccircle cx='360' cy='782' r='0.51' fill='%23fff' opacity='0.57'/%3E%3Ccircle cx='208' cy='99' r='0.35' fill='%23fff' opacity='0.34'/%3E%3Ccircle cx='797' cy='539' r='0.45' fill='%23fff' opacity='0.43'/%3E%3Ccircle cx='430' cy='157' r='0.38' fill='%23fff' opacity='0.76'/%3E%3Ccircle cx='37' cy='22' r='0.43' fill='%23fff' opacity='0.54'/%3E%3Ccircle cx='214' cy='385' r='0.54' fill='%23a9c8ff' opacity='0.54'/%3E%3Ccircle cx='426' cy='714' r='0.39' fill='%23cfe0ff' opacity='0.42'/%3E%3Ccircle cx='188' cy='201' r='0.36' fill='%23a9c8ff' opacity='0.62'/%3E%3Ccircle cx='124' cy='845' r='0.97' fill='%23fff' opacity='0.49'/%3E%3Ccircle cx='536' cy='752' r='0.4' fill='%23fff' opacity='0.31'/%3E%3Ccircle cx='719' cy='744' r='0.55' fill='%23ffe3c4' opacity='0.62'/%3E%3Ccircle cx='593' cy='44' r='0.35' fill='%23ffe3c4' opacity='0.47'/%3E%3Ccircle cx='229' cy='822' r='0.95' fill='%23cfe0ff' opacity='0.64'/%3E%3Ccircle cx='35' cy='754' r='0.36' fill='%23fff' opacity='0.25'/%3E%3Ccircle cx='330' cy='408' r='0.43' fill='%23fff' opacity='0.41'/%3E%3Ccircle cx='664' cy='83' r='0.7' fill='%23fff' opacity='0.59'/%3E%3Ccircle cx='41' cy='25' r='0.37' fill='%23fff' opacity='0.3'/%3E%3Ccircle cx='818' cy='730' r='0.35' fill='%23a9c8ff' opacity='0.64'/%3E%3Ccircle cx='512' cy='654' r='0.59' fill='%23ffd0a0' opacity='0.42'/%3E%3Ccircle cx='620' cy='551' r='0.35' fill='%23a9c8ff' opacity='0.7'/%3E%3Ccircle cx='538' cy='628' r='0.7' fill='%23fff' opacity='0.84'/%3E%3Ccircle cx='644' cy='488' r='0.7' fill='%23fff' opacity='0.8'/%3E%3Ccircle cx='501' cy='763' r='0.56' fill='%23a9c8ff' opacity='0.65'/%3E%3Ccircle cx='78' cy='41' r='0.52' fill='%23fff' opacity='0.5'/%3E%3Ccircle cx='389' cy='49' r='0.35' fill='%23cfe0ff' opacity='0.59'/%3E%3Ccircle cx='421' cy='9' r='0.68' fill='%23a9c8ff' opacity='0.84'/%3E%3Ccircle cx='767' cy='84' r='0.44' fill='%23a9c8ff' opacity='0.65'/%3E%3Ccircle cx='220' cy='69' r='0.36' fill='%23a9c8ff' opacity='0.63'/%3E%3Ccircle cx='202' cy='557' r='0.41' fill='%23ffd0a0' opacity='0.31'/%3E%3Ccircle cx='778' cy='250' r='0.35' fill='%23a9c8ff' opacity='0.57'/%3E%3Ccircle cx='72' cy='131' r='0.36' fill='%23a9c8ff' opacity='0.6'/%3E%3Ccircle cx='533' cy='119' r='0.42' fill='%23ffd0a0' opacity='0.41'/%3E%3Ccircle cx='576' cy='593' r='0.55' fill='%23ffe3c4' opacity='0.68'/%3E%3Ccircle cx='248' cy='401' r='0.64' fill='%23cfe0ff' opacity='0.46'/%3E%3Ccircle cx='835' cy='800' r='0.35' fill='%23ffd0a0' opacity='0.29'/%3E%3Ccircle cx='436' cy='849' r='0.99' fill='%23ffd0a0' opacity='0.6'/%3E%3Ccircle cx='808' cy='185' r='0.48' fill='%23fff' opacity='0.67'/%3E%3Ccircle cx='228' cy='311' r='0.49' fill='%23a9c8ff' opacity='0.56'/%3E%3Ccircle cx='758' cy='602' r='0.36' fill='%23ffd0a0' opacity='0.45'/%3E%3Ccircle cx='141' cy='812' r='0.56' fill='%23ffd0a0' opacity='0.48'/%3E%3Ccircle cx='125' cy='298' r='0.37' fill='%23ffe3c4' opacity='0.26'/%3E%3Ccircle cx='643' cy='718' r='0.35' fill='%23fff' opacity='0.61'/%3E%3Ccircle cx='771' cy='252' r='0.38' fill='%23ffd0a0' opacity='0.46'/%3E%3Ccircle cx='744' cy='71' r='0.87' fill='%23ffe3c4' opacity='0.88'/%3E%3Ccircle cx='244' cy='50' r='0.54' fill='%23a9c8ff' opacity='0.79'/%3E%3Ccircle cx='217' cy='231' r='0.44' fill='%23fff' opacity='0.67'/%3E%3Ccircle cx='672' cy='369' r='0.35' fill='%23a9c8ff' opacity='0.45'/%3E%3Ccircle cx='749' cy='476' r='0.36' fill='%23fff' opacity='0.28'/%3E%3Ccircle cx='627' cy='388' r='0.63' fill='%23a9c8ff' opacity='0.79'/%3E%3Ccircle cx='418' cy='779' r='0.46' fill='%23fff' opacity='0.53'/%3E%3Ccircle cx='297' cy='259' r='0.61' fill='%23a9c8ff' opacity='0.48'/%3E%3Ccircle cx='562' cy='261' r='0.46' fill='%23ffd0a0' opacity='0.35'/%3E%3Ccircle cx='551' cy='70' r='0.43' fill='%23ffd0a0' opacity='0.56'/%3E%3Ccircle cx='390' cy='288' r='0.63' fill='%23ffd0a0' opacity='0.43'/%3E%3Ccircle cx='169' cy='83' r='0.38' fill='%23fff' opacity='0.42'/%3E%3Ccircle cx='318' cy='692' r='0.36' fill='%23fff' opacity='0.63'/%3E%3Ccircle cx='356' cy='357' r='0.44' fill='%23ffd0a0' opacity='0.42'/%3E%3Ccircle cx='644' cy='428' r='0.47' fill='%23ffe3c4' opacity='0.36'/%3E%3Ccircle cx='433' cy='540' r='0.77' fill='%23fff' opacity='0.46'/%3E%3Ccircle cx='766' cy='332' r='0.53' fill='%23ffd0a0' opacity='0.79'/%3E%3Ccircle cx='726' cy='746' r='0.35' fill='%23fff' opacity='0.46'/%3E%3Ccircle cx='654' cy='688' r='0.94' fill='%23ffd0a0' opacity='0.48'/%3E%3Ccircle cx='338' cy='792' r='0.72' fill='%23ffd0a0' opacity='0.88'/%3E%3Ccircle cx='217' cy='98' r='0.35' fill='%23cfe0ff' opacity='0.74'/%3E%3Ccircle cx='98' cy='706' r='0.57' fill='%23ffd0a0' opacity='0.38'/%3E%3Ccircle cx='665' cy='7' r='0.35' fill='%23cfe0ff' opacity='0.71'/%3E%3Ccircle cx='553' cy='264' r='0.35' fill='%23ffe3c4' opacity='0.51'/%3E%3Ccircle cx='377' cy='654' r='0.35' fill='%23ffe3c4' opacity='0.51'/%3E%3Ccircle cx='500' cy='335' r='0.36' fill='%23cfe0ff' opacity='0.25'/%3E%3Ccircle cx='462' cy='851' r='0.36' fill='%23ffe3c4' opacity='0.58'/%3E%3Ccircle cx='755' cy='409' r='0.36' fill='%23fff' opacity='0.27'/%3E%3Ccircle cx='355' cy='557' r='0.35' fill='%23fff' opacity='0.5'/%3E%3Ccircle cx='578' cy='362' r='0.36' fill='%23a9c8ff' opacity='0.47'/%3E%3Ccircle cx='320' cy='424' r='0.57' fill='%23a9c8ff' opacity='0.54'/%3E%3Ccircle cx='585' cy='174' r='0.68' fill='%23a9c8ff' opacity='0.8'/%3E%3Ccircle cx='63' cy='426' r='0.36' fill='%23fff' opacity='0.37'/%3E%3Ccircle cx='194' cy='651' r='0.37' fill='%23cfe0ff' opacity='0.5'/%3E%3Ccircle cx='165' cy='195' r='0.4' fill='%23a9c8ff' opacity='0.3'/%3E%3Ccircle cx='510' cy='788' r='0.35' fill='%23fff' opacity='0.74'/%3E%3Ccircle cx='126' cy='50' r='0.35' fill='%23ffd0a0' opacity='0.47'/%3E%3Ccircle cx='610' cy='272' r='0.35' fill='%23fff' opacity='0.72'/%3E%3Ccircle cx='285' cy='163' r='0.88' fill='%23a9c8ff' opacity='0.69'/%3E%3Ccircle cx='270' cy='621' r='0.73' fill='%23ffe3c4' opacity='0.62'/%3E%3Ccircle cx='98' cy='72' r='0.35' fill='%23ffd0a0' opacity='0.73'/%3E%3Ccircle cx='111' cy='824' r='0.36' fill='%23ffe3c4' opacity='0.64'/%3E%3Ccircle cx='268' cy='688' r='0.35' fill='%23a9c8ff' opacity='0.49'/%3E%3Ccircle cx='322' cy='786' r='0.35' fill='%23ffe3c4' opacity='0.62'/%3E%3Ccircle cx='408' cy='542' r='0.36' fill='%23a9c8ff' opacity='0.64'/%3E%3Ccircle cx='40' cy='36' r='0.35' fill='%23fff' opacity='0.38'/%3E%3Ccircle cx='640' cy='768' r='0.38' fill='%23ffe3c4' opacity='0.43'/%3E%3Ccircle cx='815' cy='43' r='0.62' fill='%23a9c8ff' opacity='0.51'/%3E%3Ccircle cx='240' cy='9' r='0.63' fill='%23a9c8ff' opacity='0.83'/%3E%3Ccircle cx='61' cy='706' r='0.35' fill='%23a9c8ff' opacity='0.73'/%3E%3C/svg%3E"),rgb(var(--eh-void))!important;
}
[data-slot="sidebar-wrapper"]::before{
  content:"";position:fixed;inset:-40px;z-index:-1;pointer-events:none;
  background:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1130' height='1130'%3E%3Ccircle cx='190' cy='777' r='0.88' fill='%23ffd0a0' opacity='0.74'/%3E%3Ccircle cx='1113' cy='537' r='7.9' fill='%23fff' opacity='.07'/%3E%3Ccircle cx='1113' cy='537' r='3.8' fill='%23fff' opacity='.14'/%3E%3Ccircle cx='1113' cy='537' r='1.58' fill='%23fff' opacity='0.73'/%3E%3Ccircle cx='270' cy='10' r='0.66' fill='%23cfe0ff' opacity='0.48'/%3E%3Ccircle cx='168' cy='846' r='7.3' fill='%23a9c8ff' opacity='.07'/%3E%3Ccircle cx='168' cy='846' r='3.5' fill='%23a9c8ff' opacity='.14'/%3E%3Ccircle cx='168' cy='846' r='1.46' fill='%23a9c8ff' opacity='0.47'/%3E%3Ccircle cx='1121' cy='832' r='6.7' fill='%23cfe0ff' opacity='.07'/%3E%3Ccircle cx='1121' cy='832' r='3.2' fill='%23cfe0ff' opacity='.14'/%3E%3Ccircle cx='1121' cy='832' r='1.34' fill='%23cfe0ff' opacity='0.64'/%3E%3Ccircle cx='1076' cy='610' r='0.97' fill='%23a9c8ff' opacity='0.81'/%3E%3Ccircle cx='418' cy='179' r='6.0' fill='%23fff' opacity='.07'/%3E%3Ccircle cx='418' cy='179' r='2.9' fill='%23fff' opacity='.14'/%3E%3Ccircle cx='418' cy='179' r='1.2' fill='%23fff' opacity='0.79'/%3E%3Ccircle cx='28' cy='186' r='5.2' fill='%23ffd0a0' opacity='.07'/%3E%3Ccircle cx='28' cy='186' r='2.5' fill='%23ffd0a0' opacity='.14'/%3E%3Ccircle cx='28' cy='186' r='1.03' fill='%23ffd0a0' opacity='0.59'/%3E%3Ccircle cx='215' cy='48' r='6.6' fill='%23fff' opacity='.07'/%3E%3Ccircle cx='215' cy='48' r='3.1' fill='%23fff' opacity='.14'/%3E%3Ccircle cx='215' cy='48' r='1.31' fill='%23fff' opacity='0.45'/%3E%3Ccircle cx='227' cy='759' r='5.8' fill='%23a9c8ff' opacity='.07'/%3E%3Ccircle cx='227' cy='759' r='2.8' fill='%23a9c8ff' opacity='.14'/%3E%3Ccircle cx='227' cy='759' r='1.17' fill='%23a9c8ff' opacity='0.76'/%3E%3Ccircle cx='859' cy='655' r='5.2' fill='%23fff' opacity='.07'/%3E%3Ccircle cx='859' cy='655' r='2.5' fill='%23fff' opacity='.14'/%3E%3Ccircle cx='859' cy='655' r='1.03' fill='%23fff' opacity='0.63'/%3E%3Ccircle cx='631' cy='440' r='0.64' fill='%23fff' opacity='0.7'/%3E%3Ccircle cx='464' cy='414' r='0.7' fill='%23ffd0a0' opacity='0.43'/%3E%3Ccircle cx='548' cy='303' r='6.2' fill='%23fff' opacity='.07'/%3E%3Ccircle cx='548' cy='303' r='3.0' fill='%23fff' opacity='.14'/%3E%3Ccircle cx='548' cy='303' r='1.24' fill='%23fff' opacity='0.75'/%3E%3Ccircle cx='1116' cy='561' r='0.73' fill='%23cfe0ff' opacity='0.58'/%3E%3Ccircle cx='590' cy='645' r='0.64' fill='%23cfe0ff' opacity='0.31'/%3E%3Ccircle cx='755' cy='706' r='6.2' fill='%23ffe3c4' opacity='.07'/%3E%3Ccircle cx='755' cy='706' r='3.0' fill='%23ffe3c4' opacity='.14'/%3E%3Ccircle cx='755' cy='706' r='1.24' fill='%23ffe3c4' opacity='0.57'/%3E%3Ccircle cx='674' cy='349' r='0.6' fill='%23fff' opacity='0.71'/%3E%3Ccircle cx='201' cy='485' r='0.6' fill='%23fff' opacity='0.59'/%3E%3Ccircle cx='1011' cy='1077' r='0.67' fill='%23fff' opacity='0.75'/%3E%3Ccircle cx='666' cy='993' r='0.73' fill='%23ffd0a0' opacity='0.61'/%3E%3Ccircle cx='1053' cy='281' r='0.8' fill='%23ffd0a0' opacity='0.7'/%3E%3Ccircle cx='871' cy='546' r='6.2' fill='%23fff' opacity='.07'/%3E%3Ccircle cx='871' cy='546' r='3.0' fill='%23fff' opacity='.14'/%3E%3Ccircle cx='871' cy='546' r='1.25' fill='%23fff' opacity='0.82'/%3E%3Ccircle cx='742' cy='45' r='0.62' fill='%23ffd0a0' opacity='0.29'/%3E%3Ccircle cx='384' cy='1011' r='8.2' fill='%23a9c8ff' opacity='.07'/%3E%3Ccircle cx='384' cy='1011' r='4.0' fill='%23a9c8ff' opacity='.14'/%3E%3Ccircle cx='384' cy='1011' r='1.65' fill='%23a9c8ff' opacity='0.85'/%3E%3Ccircle cx='61' cy='162' r='0.9' fill='%23a9c8ff' opacity='0.56'/%3E%3Ccircle cx='1071' cy='1012' r='0.65' fill='%23fff' opacity='0.7'/%3E%3Ccircle cx='678' cy='482' r='0.82' fill='%23ffd0a0' opacity='0.45'/%3E%3Ccircle cx='603' cy='315' r='5.5' fill='%23fff' opacity='.07'/%3E%3Ccircle cx='603' cy='315' r='2.6' fill='%23fff' opacity='.14'/%3E%3Ccircle cx='603' cy='315' r='1.1' fill='%23fff' opacity='0.55'/%3E%3Ccircle cx='147' cy='806' r='0.62' fill='%23ffe3c4' opacity='0.58'/%3E%3Ccircle cx='958' cy='659' r='0.62' fill='%23ffd0a0' opacity='0.63'/%3E%3Ccircle cx='914' cy='161' r='0.6' fill='%23ffd0a0' opacity='0.3'/%3E%3Ccircle cx='34' cy='506' r='0.6' fill='%23fff' opacity='0.58'/%3E%3Ccircle cx='147' cy='608' r='0.64' fill='%23ffd0a0' opacity='0.7'/%3E%3C/svg%3E");opacity:.8;
}
@keyframes eh-twinkle{0%{opacity:.35}45%{opacity:.95}70%{opacity:.6}100%{opacity:1}}
[data-slot="sidebar-wrapper"]::after{
  content:"";position:fixed;top:4%;left:88%;width:190px;height:1.5px;z-index:-1;pointer-events:none;border-radius:2px;
  background:linear-gradient(90deg,#fff,rgb(var(--eh-ice)/.65) 12%,transparent);
  opacity:0;rotate:-24deg;animation:eh-meteor 1.1s cubic-bezier(.3,.1,.6,1) .5s 1;
}
@keyframes eh-meteor{0%{opacity:0;transform:translateX(0)}12%{opacity:.95}100%{opacity:0;transform:translateX(-880px)}}@keyframes eh-meteor-b{0%{opacity:0;transform:translateX(0)}12%{opacity:.95}100%{opacity:0;transform:translateX(-880px)}}@keyframes eh-meteor-c{0%{opacity:0;transform:translateX(0)}12%{opacity:.95}100%{opacity:0;transform:translateX(-880px)}}
[data-slot="sidebar-wrapper"]:has([data-timeline-row-kind])::after{animation-name:eh-meteor-b;top:11%;left:70%}
[data-slot="sidebar-wrapper"]:has([data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"]))::after{animation-name:eh-meteor-c;top:3%;left:84%}

[data-slot="sidebar-inset"]::before{
  content:"";position:absolute;z-index:-1;pointer-events:none;
  --w:max(1240px,min(96vw,185vh));
  width:var(--w);aspect-ratio:16/9;left:50%;top:76%;margin-left:calc(var(--w)*-.5);margin-top:calc(var(--w)*-.28);
  background:var(--theme-background-image) center/100% 100% no-repeat;
  -webkit-mask-image:radial-gradient(50% 50% at 50% 50%,#000 62%,transparent 99%);mask-image:radial-gradient(50% 50% at 50% 50%,#000 62%,transparent 99%);
  opacity:1;transition:transform 1.9s var(--eh-camera),opacity 1.5s ease,filter 1.2s ease;
  animation:eh-arrive 2.4s var(--eh-out) backwards;
}
@keyframes eh-arrive{from{opacity:0;scale:.72;rotate:7deg}}
/* conversation: camera dives toward the horizon and the light steps back */
[data-slot="sidebar-inset"]:has([data-timeline-row-kind])::before{transform:translateY(17%) scale(1.2);opacity:.46;filter:saturate(.9)}
/* agent working: the disk feeds */
[data-slot="sidebar-inset"]:has([data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"]))::before{transform:translateY(14%) scale(1.26);opacity:.66;filter:saturate(1.12)}
[data-slot="sidebar-inset"]:has([data-settings-page-scroll],[data-workspace-area="pull-requests"])::before{transform:translate(26%,-34%) scale(.8) rotate(-10deg);opacity:.4}

/* ───────── clear the slabs in front of it ───────── */
[data-slot="sidebar-inset"],[data-slot="sidebar-inset"]>.bg-background,div:has(>[data-chat-column-maximized-away]),[data-timeline-loading],
[data-workspace-area="pull-requests"],[data-workspace-area="pull-requests"]>header,[data-right-panel-surface-content]>.bg-background,
[data-right-panel-surface-content]>[aria-label="Open a surface"],.messages-timeline-scroll,[data-workspace-area="conversation"]{background:transparent!important;box-shadow:none!important}
[data-workspace-area="conversation"]:has([data-timeline-row-kind]){background:radial-gradient(62% 120% at 50% 50%,rgb(var(--eh-void)/.80) 0 48%,rgb(var(--eh-void)/.52) 74%,rgb(var(--eh-void)/.12))!important}
.sidebar-stage-backdrop{display:none!important}
[data-chat-header]{background:linear-gradient(rgb(var(--eh-void)/.72),rgb(var(--eh-void)/0))!important;border-color:transparent!important;box-shadow:none!important}
[data-preview-panel-mode],[data-right-panel-tabbar]{background:rgb(var(--eh-glass)/.74)!important}
[data-settings-page-scroll]{background:rgb(var(--eh-void)/.38)!important}

/* ───────── sidebar: a viewport ───────── */
[data-app-sidebar],[data-workspace-area="settings-nav"]{background:transparent!important;border:0!important}
[data-app-sidebar] [data-slot="sidebar-inner"]{
  background:linear-gradient(180deg,rgb(var(--eh-glass)/.44),rgb(var(--eh-glass)/.66))!important;
  -webkit-backdrop-filter:blur(18px) saturate(1.35);backdrop-filter:blur(18px) saturate(1.35);
  border-right:0!important;box-shadow:inset -1px 0 rgb(255 255 255/.055)!important;
}
[data-sidebar-row]{
  border-radius:11px!important;
  transition:background-color .22s ease,--eh-lit .5s var(--eh-out),transform .35s var(--eh-out),box-shadow .3s ease!important;
}
[data-sidebar-row]:active{transform:scale(.985);transition-duration:.08s!important}
[data-sidebar-row][aria-current="page"],[data-sidebar-row].bg-sidebar-row-active,[data-sidebar-row].bg-sidebar-row-selected{
  --eh-lit:100%;
  background:
    radial-gradient(var(--eh-lit) 1px at 50% 100%,rgb(var(--eh-hot)/.95),rgb(var(--eh-photon)/.55) 45%,transparent) ,
    radial-gradient(calc(var(--eh-lit)*.72) 92% at 50% 118%,rgb(var(--eh-photon)/.34),transparent 72%),
    rgb(255 255 255/.055)!important;
  box-shadow:inset 0 0 0 1px rgb(255 255 255/.05),0 10px 26px -16px rgb(var(--eh-photon)/.7)!important;
}
@media (hover:hover){[data-sidebar-row]:hover:not([aria-current="page"]):not(.bg-sidebar-row-active){background:rgb(255 255 255/.05)!important}
  [data-sidebar-row]:hover [data-slot="project-monogram"] svg{scale:.7}
  [data-sidebar-row]:hover [data-slot="project-monogram"]::after{rotate:156deg}}

/* each project is a small ringed world */
[data-slot="project-monogram"]{position:relative}
[data-slot="project-monogram"] text{display:none}
[data-slot="project-monogram"] svg{
  scale:.6;border-radius:50%!important;overflow:visible!important;
  background:radial-gradient(circle at 66% 72%,color-mix(in srgb,currentColor 45%,#fff) 0,color-mix(in srgb,currentColor 88%,#fff) 30%,color-mix(in srgb,currentColor 42%,#0a0b14) 88%)!important;
  transition:scale .5s var(--eh-spring);
}
[data-slot="project-monogram"]::after{
  content:"";position:absolute;left:50%;top:50%;width:112%;height:36%;translate:-50% -50%;rotate:-24deg;border-radius:50%;
  border:1.25px solid rgb(var(--eh-hot)/.9);
  -webkit-mask:radial-gradient(31% 88% at 50% 0,transparent 98%,#000);mask:radial-gradient(31% 88% at 50% 0,transparent 98%,#000);
  transition:rotate .8s var(--eh-out)}

/* ───────── composer on the horizon ───────── */
[data-slot="composer-shell"]::before,[data-chat-composer-main-surface]::after{display:none!important}
[data-slot="composer-shell"],[data-slot="composer-host"]{border-radius:20px!important}
[data-slot="composer-host"]{
  background:linear-gradient(180deg,rgb(24 25 36/.62),rgb(var(--eh-glass)/.74))!important;border:0!important;
  -webkit-backdrop-filter:blur(22px) saturate(1.5);backdrop-filter:blur(22px) saturate(1.5);
  box-shadow:inset 0 1px rgb(255 255 255/.09),0 22px 60px -22px #000!important;
  transition:box-shadow .5s ease;
}
[data-slot="composer-host"]::before{display:none!important}
[data-chat-composer-surface],[data-chat-composer-main-surface]{background:transparent!important}
/* the photon ring */
[data-slot="composer-host"]::after{
  content:""!important;position:absolute;inset:0!important;z-index:1;pointer-events:none;border:0!important;border-radius:20px!important;box-shadow:none!important;padding:1.25px;
  background:conic-gradient(from var(--eh-angle),rgb(255 255 255/.11) 0 58%,rgb(var(--eh-photon)/.55) 78%,rgb(var(--eh-hot)) 87%,rgb(var(--eh-photon)/.45) 92%,rgb(255 255 255/.11) 98%)!important;
  -webkit-mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0);mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0);
  opacity:.5;transition:opacity .5s ease;
}
[data-slot="composer-host"]:focus-within{box-shadow:inset 0 1px rgb(255 255 255/.11),0 22px 60px -22px #000,0 0 60px -22px rgb(var(--eh-photon)/.6)!important}
[data-slot="composer-host"]:focus-within::after{opacity:1;animation:eh-orbit 1.5s var(--eh-out)}
[data-slot="sidebar-inset"]:has([data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"])) [data-slot="composer-host"]::after{opacity:1;animation:eh-orbit 4s steps(60) infinite}
[data-slot="sidebar-inset"]:has([data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"])) [data-slot="composer-host"]{box-shadow:inset 0 1px rgb(255 255 255/.11),0 22px 60px -22px #000,0 0 74px -18px rgb(var(--eh-photon)/.6)!important}
@keyframes eh-orbit{to{--eh-angle:360deg}}
.composer-tiptap{caret-color:rgb(var(--eh-photon))}

/* send = a star. stop = a small black hole */
[data-chat-composer-form] button[type="submit"]{
  background:radial-gradient(circle at 50% 42%,#fff 0,rgb(var(--eh-hot)) 34%,rgb(var(--eh-photon)) 78%)!important;color:#24140a!important;border:0!important;
  box-shadow:0 0 0 0 rgb(var(--eh-photon)/.4),0 0 20px -3px rgb(var(--eh-photon)/.75)!important;
  transition:scale .45s var(--eh-spring),box-shadow .35s ease,opacity .25s ease,filter .25s ease!important;
}
[data-chat-composer-form] button[type="submit"] svg{transition:translate .45s var(--eh-spring)}
[data-chat-composer-form] button[type="submit"]:not(:disabled):hover{scale:1.09;box-shadow:0 0 0 5px rgb(var(--eh-photon)/.16),0 0 34px 0 rgb(var(--eh-photon)/.85)!important}
[data-chat-composer-form] button[type="submit"]:not(:disabled):hover svg{translate:0 -2px}
[data-chat-composer-form] button[type="submit"]:not(:disabled):active{scale:.88;transition-duration:.08s!important}
[data-chat-composer-form] button[type="submit"]:disabled{filter:saturate(.35) brightness(.55);box-shadow:none!important;opacity:.8}
[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"]){
  background:#040408!important;color:rgb(var(--eh-hot))!important;
  box-shadow:0 0 0 1.5px rgb(var(--eh-hot)),0 0 14px 1px rgb(var(--eh-photon)/.9),inset 0 0 9px rgb(var(--eh-photon)/.45)!important;
  transition:scale .45s var(--eh-spring)!important}
[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"]):hover{scale:1.09}
[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"]):active{scale:.88}
@keyframes eh-accrete{to{filter:brightness(1.35)}}

/* ───────── messages ───────── */
[data-timeline-row-kind]>*{animation:eh-rise .42s var(--eh-out) backwards}
@keyframes eh-rise{from{opacity:0;translate:0 10px}}
[data-user-message-bubble]{
  background:linear-gradient(180deg,rgb(46 43 48/.80),rgb(30 28 35/.82))!important;border:0!important;border-radius:18px 18px 6px 18px!important;
  box-shadow:inset 0 1px rgb(var(--eh-hot)/.16),inset 0 0 0 1px rgb(255 255 255/.05),0 14px 34px -22px rgb(var(--eh-photon)/.7)!important;
}
[data-message-role="user"] [data-user-message-bubble]{transform-origin:100% 100%;animation:eh-land .5s var(--eh-out) backwards}
@keyframes eh-land{from{opacity:0;transform:translateY(18px) scale(.95)}}
.chat-markdown{text-shadow:0 1px 2px rgb(var(--eh-void)/.7)}
.chat-markdown-codeblock{background:rgb(7 8 13/.86)!important;border:0!important;border-radius:14px!important;box-shadow:inset 0 0 0 1px rgb(255 255 255/.07),inset 0 1px rgb(var(--eh-ice)/.13)!important}
[data-thread-details-card],[data-slot="card"]{
  background:linear-gradient(180deg,rgb(22 23 33/.60),rgb(var(--eh-glass)/.72))!important;border:0!important;border-radius:18px!important;
  -webkit-backdrop-filter:blur(18px) saturate(1.35);backdrop-filter:blur(18px) saturate(1.35);
  box-shadow:inset 0 0 0 1px rgb(255 255 255/.06),inset 0 1px rgb(255 255 255/.07),0 24px 50px -28px #000!important;
}
[data-slot="settings-group"].rounded-xl{background:rgb(17 18 27/.70)!important;border-color:transparent!important;border-radius:16px!important;box-shadow:inset 0 0 0 1px rgb(255 255 255/.06),inset 0 1px rgb(255 255 255/.05)!important}

/* ───────── floating layers ───────── */
[data-slot="menu-popup"],[data-slot="menu-sub-content"],[data-slot="select-popup"],[data-slot="popover-popup"],[data-slot="combobox-popup"],[data-slot="autocomplete-popup"],[data-slot="preview-card-popup"],[data-slot="command-dialog-popup"],[data-slot="command-overlay-popup"],[data-slot="alert-dialog-popup"],[data-slot="dialog-popup"],[data-slot="sheet-popup"],[data-context-menu="true"]{
  background:linear-gradient(180deg,rgb(27 28 40/.86),rgb(14 15 23/.92))!important;border:0!important;border-radius:16px!important;
  -webkit-backdrop-filter:blur(26px) saturate(1.5);backdrop-filter:blur(26px) saturate(1.5);
  box-shadow:inset 0 0 0 1px rgb(255 255 255/.075),inset 0 1px rgb(var(--eh-hot)/.16),0 34px 80px -24px #000,0 0 90px -50px rgb(var(--eh-photon)/.8)!important;
}
[data-slot="command-dialog-popup"],[data-slot="dialog-popup"],[data-slot="alert-dialog-popup"]{animation:eh-emerge .5s var(--eh-out) backwards}
@keyframes eh-emerge{from{opacity:0;scale:.94;filter:blur(8px)}}
[data-slot="menu-popup"],[data-slot="select-popup"],[data-slot="popover-popup"],[data-context-menu="true"]{animation:eh-open .26s var(--eh-out) backwards}
@keyframes eh-open{from{opacity:0;scale:.96}}
[data-slot="dialog-backdrop"]{background:rgb(3 4 7/.55)!important;-webkit-backdrop-filter:blur(7px);backdrop-filter:blur(7px)}
[data-slot="menu-item"],[data-slot="menu-checkbox-item"],[data-slot="menu-radio-item"],[data-slot="select-item"],[data-slot="command-item"],[data-slot="combobox-item"],[data-slot="autocomplete-item"]{border-radius:10px!important;transition:background-color .12s ease!important}
[data-slot="menu-item"][data-highlighted],[data-slot="menu-checkbox-item"][data-highlighted],[data-slot="menu-radio-item"][data-highlighted],[data-slot="select-item"][data-highlighted],[data-slot="command-item"][data-highlighted],[data-slot="combobox-item"][data-highlighted],[data-slot="autocomplete-item"][data-highlighted],[data-slot="menu-sub-trigger"][data-popup-open],[data-slot="command-item"][data-selected="true"]{background:radial-gradient(70% 90% at 50% 125%,rgb(var(--eh-photon)/.24),transparent 75%),rgb(255 255 255/.075)!important;color:#fff!important}
[data-slot="tooltip-popup"]{background:rgb(20 21 31/.95)!important;border:0!important;border-radius:9px!important;box-shadow:inset 0 0 0 1px rgb(255 255 255/.08),0 12px 28px -12px #000!important}
[data-slot="tooltip-popup"]::before,[data-slot="popover-popup"]::before,[data-slot="select-popup"]::before,[data-slot="autocomplete-popup"]::before{display:none!important}

/* ───────── controls you can feel ───────── */
[data-slot="button"],[data-slot="toggle"]{transition:background-color .18s ease,color .18s ease,box-shadow .25s ease,opacity .18s ease,scale .4s var(--eh-spring)!important}
[data-slot="button"]:not(:disabled):active,[data-slot="toggle"]:active{scale:.95;transition-duration:.07s!important}
[data-slot="input"],[data-slot="select-trigger"]{transition:box-shadow .25s ease,background-color .2s ease!important}
[data-slot="switch"]{box-shadow:inset 0 1px 3px rgb(0 0 0/.6)!important;transition:background .35s ease,box-shadow .35s ease!important}
[data-slot="switch"][data-checked]{background:linear-gradient(90deg,rgb(168 84 30),rgb(var(--eh-photon)))!important;box-shadow:0 0 16px -3px rgb(var(--eh-photon)/.8)!important}
[data-slot="switch-thumb"]{background:#b9bcc9!important;box-shadow:inset -4px -1px 4px rgb(20 22 34/.85)!important;transition:translate .5s var(--eh-spring),background-color .3s,box-shadow .4s,scale .2s!important}
[data-slot="switch"][data-checked] [data-slot="switch-thumb"]{background:#fffaf3!important;box-shadow:0 0 8px rgb(var(--eh-hot)/.9)!important}
::-webkit-scrollbar-thumb,[data-slot="scroll-area-thumb"]{background-color:rgb(255 255 255/.15)!important;border-radius:9px}
::-webkit-scrollbar-thumb:hover,[data-slot="scroll-area-thumb"]:hover{background-color:rgb(var(--eh-photon)/.55)!important}
::selection{background:rgb(var(--eh-photon)/.34);color:#fff}
svg.lucide{stroke-width:1.75}

[data-slot="composer-context-strip"]{margin-top:8px;padding:4px 8px!important;border-radius:14px!important;background:rgb(var(--eh-glass)/.70)!important;border:0!important;box-shadow:inset 0 0 0 1px rgb(255 255 255/.055)!important}
[data-slot="select-trigger"],[data-settings-page-scroll] [data-slot="input"]{background-color:rgb(255 255 255/.045)!important;border-color:rgb(255 255 255/.09)!important}
[data-slot="select-trigger"]::before{display:none!important}
[data-slot="select-trigger"]:hover{background-color:rgb(255 255 255/.08)!important}
[data-slot="input"]:focus-visible,[data-slot="select-trigger"]:focus-visible{box-shadow:0 0 0 1.5px rgb(var(--eh-photon)/.75),0 0 24px -6px rgb(var(--eh-photon)/.6)!important}

/* ═════════ v2 · one light source: the disk lights every surface ═════════ */
:root{--eh-lum:.55;
  --eh-rim-mask:linear-gradient(#000 0 0) content-box exclude,linear-gradient(#000 0 0);
  --eh-lift:0 1px 1px rgb(0 0 0/.5),0 10px 22px -8px rgb(0 0 0/.75),0 36px 64px -24px #000}

/* sidebar: a floating pane, lit from its lower right */
[data-app-sidebar] [data-slot="sidebar-inner"]{
  position:relative;height:calc(100% - 16px)!important;width:calc(100% - 10px)!important;margin:8px 0 8px 8px;border-radius:20px!important;overflow:hidden;
  background:
    radial-gradient(130% 46% at 108% 104%,rgb(var(--eh-photon)/.17),transparent 72%),
    radial-gradient(120% 34% at 0 0,rgb(var(--eh-ice)/.10),transparent 74%),
    linear-gradient(180deg,rgb(24 26 38/.90),rgb(14 15 23/.84))!important;
  -webkit-backdrop-filter:none!important;backdrop-filter:none!important;
  box-shadow:var(--eh-lift)!important}
[data-app-sidebar] [data-slot="sidebar-inner"]::after,[data-thread-details-card]::after{
  content:"";position:absolute;inset:0;z-index:5;pointer-events:none;border-radius:inherit;padding:1px;
  -webkit-mask:var(--eh-rim-mask);mask:var(--eh-rim-mask);opacity:var(--eh-rim,.72);transition:opacity 1.2s ease}
[data-app-sidebar] [data-slot="sidebar-inner"]::after{
  background:radial-gradient(90% 44% at 100% 92%,rgb(var(--eh-hot)),rgb(var(--eh-photon)/.55) 42%,transparent),linear-gradient(170deg,rgb(var(--eh-ice)/.42),rgb(255 255 255/.10) 30%,rgb(255 255 255/.05))}

[data-app-sidebar] [data-slot="sidebar-inner"]>:first-child{margin-top:-8px}
/* the disk keeps going behind the pane, so the glass has something to refract */
[data-slot="sidebar-wrapper"]{overflow:clip!important}
[data-slot="sidebar-inset"]{overflow:clip!important;overflow-clip-margin:320px}

/* details card: same light, from its lower left */
[data-thread-details-card]{
  position:relative;
  background:
    radial-gradient(120% 40% at -6% 104%,rgb(var(--eh-photon)/.16),transparent 72%),
    linear-gradient(180deg,rgb(34 36 51/.70),rgb(15 16 25/.80))!important;
  box-shadow:var(--eh-lift)!important}
[data-thread-details-card]::after{
  background:radial-gradient(90% 40% at 0 94%,rgb(var(--eh-hot)),rgb(var(--eh-photon)/.5) 42%,transparent),linear-gradient(190deg,rgb(var(--eh-ice)/.42),rgb(255 255 255/.10) 30%,rgb(255 255 255/.05))}
[data-slot="sidebar-wrapper"]:has([data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"])){--eh-rim:1}

/* composer: thick glass standing over the disk */
[data-slot="composer-host"]{
  background:
    radial-gradient(62% 70% at 50% 128%,rgb(var(--eh-photon)/.26),transparent 76%),
    linear-gradient(180deg,rgb(42 44 60/.74),rgb(18 19 29/.84))!important;
  box-shadow:inset 0 1px rgb(255 255 255/.13),inset 0 -1px rgb(var(--eh-photon)/.42),inset 0 -26px 34px -30px rgb(var(--eh-photon)/.55),var(--eh-lift)!important}
[data-slot="composer-host"]:focus-within{box-shadow:inset 0 1px rgb(255 255 255/.17),inset 0 -1px rgb(var(--eh-hot)/.7),inset 0 -30px 38px -28px rgb(var(--eh-photon)/.7),var(--eh-lift),0 14px 70px -26px rgb(var(--eh-photon)/.8)!important}
[data-slot="sidebar-inset"]:has([data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"])) [data-slot="composer-host"]{box-shadow:inset 0 1px rgb(255 255 255/.17),inset 0 -1px rgb(var(--eh-hot)/.8),inset 0 -34px 40px -26px rgb(var(--eh-photon)/.8),var(--eh-lift),0 14px 80px -22px rgb(var(--eh-photon)/.85)!important}

/* messages with weight */
[data-user-message-bubble]{
  background:radial-gradient(90% 120% at 100% 120%,rgb(var(--eh-photon)/.22),transparent 70%),linear-gradient(180deg,rgb(62 59 68/.90),rgb(37 35 45/.92))!important;
  box-shadow:inset 0 1px rgb(255 255 255/.17),inset 0 0 0 1px rgb(255 255 255/.045),0 2px 3px rgb(0 0 0/.4),0 18px 34px -16px #000!important}
.chat-markdown-codeblock{
  background:linear-gradient(180deg,rgb(8 9 14/.94),rgb(13 14 21/.92))!important;
  box-shadow:inset 0 3px 10px -3px #000,inset 0 0 0 1px rgb(255 255 255/.05),0 1px rgb(255 255 255/.09)!important}

/* the selected thread is a raised key */
[data-sidebar-row][aria-current="page"],[data-sidebar-row].bg-sidebar-row-active,[data-sidebar-row].bg-sidebar-row-selected{
  background:
    radial-gradient(var(--eh-lit) 1px at 50% 100%,rgb(var(--eh-hot)/.95),rgb(var(--eh-photon)/.55) 45%,transparent),
    radial-gradient(calc(var(--eh-lit)*.8) 90% at 50% 122%,rgb(var(--eh-photon)/.38),transparent 74%),
    linear-gradient(180deg,rgb(255 255 255/.135),rgb(255 255 255/.06))!important;
  box-shadow:inset 0 1px rgb(255 255 255/.16),inset 0 0 0 1px rgb(255 255 255/.045),0 2px 3px rgb(0 0 0/.35),0 14px 24px -12px #000!important}
@media (hover:hover){[data-sidebar-row]:hover:not([aria-current="page"]):not(.bg-sidebar-row-active){background:linear-gradient(180deg,rgb(255 255 255/.085),rgb(255 255 255/.04))!important;box-shadow:inset 0 1px rgb(255 255 255/.08)}}

/* cards and popups pick up the same bevel */
[data-slot="settings-group"].rounded-xl,[data-slot="card"]{background:linear-gradient(180deg,rgb(36 38 53/.72),rgb(19 20 30/.78))!important;box-shadow:inset 0 1px rgb(255 255 255/.12),inset 0 0 0 1px rgb(255 255 255/.04),0 18px 34px -20px #000!important}

[data-sidebar-row] span.truncate.tabular-nums>*{vertical-align:middle}

/* ───────── v2 · quieter ───────── */
[data-slot="sidebar-wrapper"]:has([data-timeline-row-kind])::before{opacity:0;transition:opacity 1.2s ease}
[data-slot="sidebar-inset"]:has([data-timeline-row-kind])::before{transform:translateY(25%) scale(1.22);opacity:.5}
[data-slot="sidebar-inset"]:has([data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"]))::before{transform:translateY(22%) scale(1.28);opacity:.72}
[data-thread-details-card] :is(.border-t,.border-b){border-color:rgb(255 255 255/.045)!important}
[data-thread-details-card] svg.lucide{opacity:.6}
[data-chat-header] :has(>.font-mono.tabular-nums){background:transparent!important;border-color:transparent!important;box-shadow:none!important;opacity:.45;transition:opacity .2s}
[data-chat-header] .font-mono.tabular-nums{font-family:inherit!important}
[data-chat-header] :has(>.font-mono.tabular-nums):hover{opacity:1}

@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation:none!important}
  [data-slot="sidebar-inset"]::before{transition:opacity .3s ease!important}
}

/* ===== Event Horizon v3: live scene and interaction light ===== */
/* The canvas takes the picture's exact box inside the main inset. */
[data-event-horizon-scene]{
  position:absolute;z-index:-1;pointer-events:none;
  --w:max(1240px,min(96vw,185vh));
  width:var(--w);height:calc(var(--w)*9/16);left:50%;top:76%;margin-left:calc(var(--w)*-.5);margin-top:calc(var(--w)*-.28);
  -webkit-mask-image:radial-gradient(50% 50% at 50% 50%,#000 62%,transparent 99%);mask-image:radial-gradient(50% 50% at 50% 50%,#000 62%,transparent 99%);
  opacity:0;transition:transform 1.9s var(--eh-camera),opacity 1.5s ease;
}
/* Live: show the canvas and drop the fallback picture (it stays for no-WebGL). */
html[data-event-horizon-live] [data-event-horizon-scene]{opacity:1!important}
html[data-event-horizon-live] [data-slot="sidebar-inset"]::before{background-image:none!important}
/* Same thread / working / settings camera moves as the picture; shading is the shader's job. */
[data-slot="sidebar-inset"]:has([data-timeline-row-kind]) [data-event-horizon-scene]{transform:translateY(25%) scale(1.22)}
[data-slot="sidebar-inset"]:has([data-timeline-row-kind="working"],[data-chat-composer-form] button[aria-label^="Stop"]:not([aria-label*="voice"])) [data-event-horizon-scene]{transform:translateY(22%) scale(1.28)}
html[data-event-horizon-live] [data-workspace-area="conversation"]:has([data-timeline-row-kind]){background:none!important}
html[data-event-horizon-live] [data-slot="sidebar-inset"]:has([data-settings-page-scroll],[data-workspace-area="pull-requests"]) [data-event-horizon-scene]{opacity:.4!important}
[data-slot="sidebar-inset"]:has([data-settings-page-scroll],[data-workspace-area="pull-requests"]) [data-event-horizon-scene]{transform:translate(26%,-34%) scale(.8) rotate(-10deg)}

/* Pointer-following rim light on the panels near the cursor. */
[data-eh-near]::before{
  content:"";position:absolute;inset:0;z-index:6;border-radius:inherit;pointer-events:none;padding:1.5px;
  -webkit-mask:var(--eh-rim-mask);mask:var(--eh-rim-mask);
  background:radial-gradient(260px circle at var(--eh-mx,50%) var(--eh-my,50%),
    rgb(var(--eh-hot)/calc(var(--eh-near,0)*1)),
    rgb(var(--eh-photon)/calc(var(--eh-near,0)*.5)) 45%,
    transparent 72%);
}
[data-slot="composer-host"][data-eh-near]::before{display:block!important}

/* Brief warm rim flash on send and on done. */
@keyframes eh-pulse-send{0%{filter:none}18%{filter:brightness(1.9) drop-shadow(0 0 16px rgb(var(--eh-photon)/.75))}100%{filter:none}}
@keyframes eh-pulse-done{0%{filter:none}20%{filter:brightness(1.6) drop-shadow(0 0 22px rgb(var(--eh-hot)/.7))}100%{filter:none}}
html[data-event-horizon-pulse="sent"] [data-slot="composer-host"]::after{animation:eh-pulse-send .9s var(--eh-out) 1!important}
html[data-event-horizon-pulse="done"] [data-slot="composer-host"]::after{animation:eh-pulse-done 1.2s var(--eh-out) 1!important}

@media (prefers-reduced-motion: reduce){
  [data-event-horizon-scene]{transition:none!important;animation:none!important}
  [data-eh-near]::before{display:none!important}
  html[data-event-horizon-pulse] [data-slot="composer-host"]::after{animation:none!important}
}
`,
};
