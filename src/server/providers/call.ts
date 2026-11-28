import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProviderKind } from './connections';

/*
  One generation call's own choices, read by everything that call runs:

  - `provider`: the provider this call renders on in place of the selected
    one, named by the caller.
    Routing, prices and refusals all read the provider through
    `getRememberedProvider`, so the whole call sees the same answer.
  - `batchId`: the id every job the call queues carries in its params, so the
    caller can wait on the call's work as one thing.

  Outside a call there is no store and the selected provider applies.
*/
export interface GenerationCall {
  provider?: ProviderKind;
  batchId?: string;
}

export const generationCall = new AsyncLocalStorage<GenerationCall>();
