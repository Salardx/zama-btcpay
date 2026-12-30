// The proof page through Nym's mixnet: the same page, on another route.
import { goThroughNym } from './page.ts';

goThroughNym('proof');
await import('../proof.ts');
