import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { buildExport, zipFiles } from '../renderer/export.mjs';
import engine from '../native-engine.cjs';

test('export preserves raw engine text and writes an interoperable ZIP with relative assets', async () => {
  const name = 'img-0123456789abcdef.png';
  const payload = {
    markdown: '# Café\n\n![](assets/' + name + ')\n',
    semanticJSON: '{"children":[]}',
    assets: { [name]: 'AQIDBA==' },
  };
  const entries = buildExport(payload, 'my-document', { formats: ['md', 'json'], image_mode: 'reference' });
  const archive = await zipFiles(entries);
  const command = engine.engineCommand({ packaged: false, repository: path.resolve(import.meta.dirname, '../..') });
  const result = execFileSync(command.file, ['-c', [
    'import io, json, sys, zipfile',
    'with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as z:',
    '    assert z.testzip() is None',
    '    print(json.dumps({n: list(z.read(n)) for n in sorted(z.namelist())}))',
  ].join('\n')], { env: command.env, input: archive, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), {
    ['assets/' + name]: [1, 2, 3, 4],
    'my-document.json': [...Buffer.from(payload.semanticJSON)],
    'my-document.md': [...Buffer.from(payload.markdown)],
  });
  assert.equal(buildExport(payload, 'my-document', { formats: ['md'], image_mode: 'embed' }).length, 1);
  await assert.rejects(zipFiles([{ name: '../outside.md', data: new Uint8Array() }]), /Invalid/);
  await assert.rejects(zipFiles([entries[0], { ...entries[0], name: 'MY-DOCUMENT.MD' }]), /duplicate/);
});
