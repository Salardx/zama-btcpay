// Puts the videos and their page on the demo site: node publish.mjs <artifacts> <site folder> <link to the run>
//
// <artifacts> holds what one run of video.yml kept, each artifact in a folder of its name. An older run has no video of
// the route through Nym: then the page shows the other alone. The logs and the screenshots stay with the run.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [artifacts, site, run] = process.argv.slice(2);
mkdirSync(site, { recursive: true });
copyFileSync(join(import.meta.dirname, 'page', 'index.html'), join(site, 'index.html'));
const chapters = {};
for (const [name, folder] of [
  ['demo', join(artifacts, 'zama-btcpay-video')],
  ['nym', join(artifacts, 'zama-btcpay-video-nym')],
]) {
  if (!existsSync(folder)) continue;
  copyFileSync(join(folder, `zama-btcpay-${name}.mp4`), join(site, `zama-btcpay-${name}.mp4`));
  copyFileSync(join(folder, 'thumbnail.png'), join(site, `zama-btcpay-${name}.png`));
  chapters[name] = JSON.parse(readFileSync(join(folder, 'assembled.json'), 'utf8')).chapters;
}
writeFileSync(join(site, 'video.json'), JSON.stringify({ run, chapters }));
console.log(`${site}: ${Object.keys(chapters).join(', ')}`);
