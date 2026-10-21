import { enableCompileCache } from 'node:module';
if (process.env.CC) console.log(enableCompileCache(process.env.CC));
const t=Date.now(); const {chromium} = await import('playwright-core'); console.log('import pw', Date.now()-t);
