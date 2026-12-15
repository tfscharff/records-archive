// npm run build:web    Bundles the page into dist/web.

import { buildWeb } from './lib.mjs';

await buildWeb();
console.log('Built the page into dist/web.');
