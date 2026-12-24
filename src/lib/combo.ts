// Combo missions (missions.combo, the "Combo" kind at /admin): "combine 2 or
// more past missions". On the submit page people tick what their project
// involves, and the form asks for what that kind of mission asks for:
//   software  a repo whose README says how to set it up and run it (a CLI,
//             a desktop app, a script...: no playable link)
//   web dev   a repo and a playable link (a live, deployed site)
//   game dev  a repo and the game's itch.io page
//   Slack bot a repo, the public channel the bot is in, its app link, its 2
//             extra features (checked by the feature checker) and Nest
//   CAD       the Printables page, the design files (a STEP among them) and
//             the source (Onshape link or the file)
//   hardware  a repo that passes the hardware checks; time can be Lapse
// (formFor in src/lib/submissions.ts). Their time can be Hackatime projects
// or, with a hardware part, Lapse timelapses: hardware missions' Lapse-only
// rule doesn't apply, since the other parts are tracked on Hackatime.

export const COMBO_KINDS = [
  { value: 'software', name: 'Software', help: 'a repo with setup instructions in its README' },
  { value: 'web', name: 'Web dev', help: 'a repo and a live, deployed site' },
  { value: 'game', name: 'Game dev', help: 'a repo and your game on itch.io' },
  { value: 'slackBot', name: 'Slack bot', help: "a repo, your bot's channel and its features" },
  { value: 'cad', name: 'CAD', help: 'your design on Printables, its files and source' },
  { value: 'hardware', name: 'Hardware', help: 'a repo with your PCB files' },
] as const;
export type ComboKindName = (typeof COMBO_KINDS)[number]['value'];

export const isComboKind = (v: string): v is ComboKindName => COMBO_KINDS.some((k) => k.value === v);

/** What a combo project with these parts needs. */
export function comboKind(kinds: readonly string[]) {
  const has = (k: ComboKindName) => kinds.includes(k);
  const software = has('software');
  const web = has('web');
  const game = has('game');
  const slackBot = has('slackBot');
  const cad = has('cad');
  const hardware = has('hardware');
  return {
    software,
    web,
    game,
    slackBot,
    cad,
    hardware,
    // a repo: anything but CAD alone (CAD's "code" is its Printables page)
    repo: software || web || game || slackBot || hardware,
  };
}
export type ComboKind = ReturnType<typeof comboKind>;

/** "Web dev + CAD" */
export const comboLabel = (kinds: readonly string[]) =>
  COMBO_KINDS.filter((k) => kinds.includes(k.value)).map((k) => k.name).join(' + ');
