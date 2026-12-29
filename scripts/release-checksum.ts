import {createHash} from 'node:crypto';
import {readFile, readdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const directory = 'release-dist';
const filename = 'tg-yolo-cli-' + process.argv[2] + '.tgz';
const tarballs = (await readdir(directory)).filter(name => name.endsWith('.tgz'));
if (tarballs.length !== 1 || tarballs[0] !== filename) {
  throw new Error('Expected only ' + filename + ' in ' + directory);
}

const archive: Buffer = await readFile(join(directory, filename));
const digest: string = createHash('sha256').update(archive).digest('hex');
await writeFile(join(directory, 'SHA256SUMS'), digest + '  ' + filename + '\n');
