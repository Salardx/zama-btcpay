// The pay page through Nym's mixnet: the same page, on another route.
import { goThroughNym } from './page.ts';

goThroughNym('pay');
await import('../pay.ts');
