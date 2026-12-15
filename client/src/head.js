// dsh-genshin-account — browser half (web client module bundle).
//
// Format: window.__ModuleLoader__.load({ id, factory }) — the boot protocol's
// registration handoff. `id` must equal the package name; the factory gets a
// synchronous `require` whose seed table includes react.
//
// The page is two slot registrations with the same string key:
//   - `sidebar.panellist` renders the icon (props: { size, active } only — the
//     sidebar owns the button and the click),
//   - `main` (keyed by the same id) renders the panel.
//
// Two kinds of traffic with the host half:
//   - reads: same-origin JSON routes under /dsh-genshin-account (summary,
//     character, artifacts, weapons, state, sync, upload-good),
//   - writes: this plugin's own Config through `ctx.configForms`, which rides
//     the settings document's revision fence instead of a private namespace.
window.__ModuleLoader__.load({ id: "dsh-genshin-account", factory: (require) => {
  var module = { exports: {} };
