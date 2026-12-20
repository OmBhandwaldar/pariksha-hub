import { readdirSync, readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const files = (dir: string) => (readdirSync(new URL(`../${dir}`, import.meta.url), { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => `${dir}/${f}`);

/** Every route in the code, as the front door shows it. */
function routesInCode() {
  const found = new Set<string>();
  for (const file of [...files('src/services'), ...files('src/simulators'), 'src/shared/service.ts', 'src/shared/http.ts'])
    for (const [, method, path] of read(file).matchAll(/app\.(get|post|put|patch|delete)\('([^']+)'/g)) {
      const service = /src\/services\/(\w+)\//.exec(file)?.[1];
      const simulator = /src\/simulators\/(\w+)\.ts/.exec(file)?.[1];
      const prefixes = service ? [`/api/${service}`] : !simulator ? ['/api/{service}'] : simulator === 'messaging' ? ['/sim/sms', '/sim/whatsapp'] : simulator === 'common' ? ['gateway', 'sms', 'whatsapp', 'hub', 'department'].map((s) => `/sim/${s}`) : [`/sim/${simulator}`];
      for (const prefix of prefixes) found.add(`${method} ${prefix}${path!.replace(/:(\w+)/g, '{$1}')}`);
    }
  return found;
}
function routesInDocument() {
  const found = new Set<string>();
  let path = '';
  for (const line of read('docs/openapi.yaml').split('\n')) {
    path = /^ {2}(\/\S+):$/.exec(line)?.[1] ?? path;
    const method = /^ {4}(get|post|put|patch|delete):/.exec(line)?.[1];
    if (method) found.add(`${method} ${path}`);
  }
  return found;
}
/** What our services call on an outside system. Departments and vendors define these, not us. */
const OUTSIDE = new Set(['post /sim/gateway/charges', 'get /sim/gateway/orders/{id}', 'post /sim/gateway/refunds', 'post /sim/sms/messages', 'post /sim/whatsapp/messages', 'post /sim/department/departments/{code}/alerts']);

test('the API document lists exactly the endpoints that exist', () => {
  const [code, document] = [routesInCode(), routesInDocument()];
  expect(code.size).toBeGreaterThan(60);
  expect([...code].filter((r) => !document.has(r) && !OUTSIDE.has(r)), 'missing from docs/openapi.yaml').toEqual([]);
  expect([...document].filter((r) => !code.has(r)), 'documented but gone').toEqual([]);
});
