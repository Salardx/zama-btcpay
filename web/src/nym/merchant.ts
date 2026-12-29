// The merchant page through Nym's mixnet: the same page, on another route.
import { goThroughNym } from './page.ts';

goThroughNym('merchant');
await import('../merchant.ts');
