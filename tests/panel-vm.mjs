// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const language=readFileSync(new URL('../panel/i18n.js',import.meta.url),'utf8');

// Load the same language layer as index.html when running isolated UI fragments.
export function runPanel(source,context={},languages=['zh-CN']){
  context.navigator??={};
  context.navigator.languages??=languages;
  return runInNewContext(language+'\n'+source,context);
}
