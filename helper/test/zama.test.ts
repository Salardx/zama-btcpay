import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ZamaError } from '@zama-fhe/sdk';

import { toFailure } from '../src/zama.ts';

void describe('toFailure', () => {
  void it('says the merchant has to delegate when there is no delegation or it expired', () => {
    assert.equal(toFailure(new ZamaError('DELEGATION_NOT_FOUND', 'none')).kind, 'not_delegated');
    assert.equal(toFailure(new ZamaError('DELEGATION_EXPIRED', 'old')).kind, 'not_delegated');
  });

  void it('says the merchant may not read an amount it was not a party to', () => {
    assert.equal(toFailure(new ZamaError('NOT_ENTITLED', 'no')).kind, 'not_entitled');
  });

  void it('asks to retry what the SDK calls transient', () => {
    assert.equal(toFailure(new ZamaError('DELEGATION_NOT_PROPAGATED', 'soon')).kind, 'retry_later');
    assert.equal(toFailure(new ZamaError('RPC_RATE_LIMITED', 'slow down')).kind, 'retry_later');
  });

  void it('reports anything else as an upstream failure', () => {
    assert.equal(toFailure(new ZamaError('DECRYPTION_FAILED', 'kms')).kind, 'upstream_failed');
    assert.equal(toFailure(new Error('socket hang up')).kind, 'upstream_failed');
    assert.equal(toFailure('odd').kind, 'upstream_failed');
  });
});
