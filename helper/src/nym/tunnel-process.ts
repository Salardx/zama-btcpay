// Started by route.ts next to this folder, one process per tunnel.
import { getTunnelState, mixFetch, setupMixTunnel } from '@nymproject/mix-fetch';

import { serveTunnelProcess } from './process.ts';

serveTunnelProcess({ getTunnelState, mixFetch, setupMixTunnel });
