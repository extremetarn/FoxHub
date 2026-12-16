// SPDX-License-Identifier: AGPL-3.0-only
// Only the owner grants capabilities. An option map is a partial declaration.
// Project grants also accept false to override legacy project-source defaults.
const grants = ['send','read_state','inspect_delivery','list_sessions','create_session'];
const isMap = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validGrant = ([name,option]) => grants.includes(name) &&
  (option === true || isMap(option) || (option === false && ['list_sessions','create_session'].includes(name)));
export const validCapabilities = value => isMap(value) && Object.entries(value).every(validGrant);

function capabilitiesOf(value) {
  let parsed=value;
  if (typeof parsed==='string') {
    try { parsed=JSON.parse(parsed); } catch { return {}; }
  }
  return isMap(parsed) ? Object.fromEntries(Object.entries(parsed).filter(validGrant)) : {};
}

function projectModes(source, grants) {
  if (source==='native') return ['existing','new'];
  if (!['host','published'].includes(source)) return [];
  // Old catalogs exposed both actions. Declaring either switches to explicit grants.
  const legacy=!Object.hasOwn(grants,'list_sessions') && !Object.hasOwn(grants,'create_session');
  const modes=['project'];
  if (legacy || grants.list_sessions) modes.push('existing');
  if (legacy || grants.create_session) modes.push('new');
  return modes;
}

const builtins = new Map([
  ['codex', {kind:'native',transport:'codex-hub-batch'}],
  ['zcode', {kind:'plugin',transport:'extension-queue'}]
]);
export const isBuiltin = id => id==='owner' || builtins.has(id);
const active = card => card.wake && card.signal!=='pull';

// Read-only view of a trusted identity row. Never use names or client-supplied
// adapter metadata to select a native dispatcher or grant a capability.
export function decodeCard(row) {
  if (!row) return row;
  const card={...row,capabilities:capabilitiesOf(row.capabilities)};
  if (row.id==='owner') return card;
  const builtin=row.id===row.access && builtins.get(row.access);
  const project_modes=projectModes(card.project_source,card.capabilities);
  if (builtin) {
    card.adapter={kind:builtin.kind,transport:active(card)?builtin.transport:'pull',project_modes};
  } else if (card.capabilities.send) {
    // Pull controls wakeup. A plugin may still explicitly ask for work via ready.
    card.adapter={kind:'plugin',transport:'hand-off',project_modes};
  } else {
    card.adapter={kind:'listener',transport:active(card)?'long-poll':'pull',project_modes};
  }
  return card;
}

export const takesHandoffs = card => card?.adapter?.transport==='hand-off';
export function deliveryPlan(card) {
  const {transport}=card.adapter;
  const state=!active(card) ? 'inbox' :
    transport==='codex-hub-batch' ? 'queued' : transport==='extension-queue' ? 'pending' : 'waiting';
  return {state,transport};
}
