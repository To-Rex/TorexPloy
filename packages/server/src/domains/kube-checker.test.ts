/**
 * The DNS check for a cluster behind a load balancer that has a name and no address: a domain is a CNAME to it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkDns } from './checker.ts';

const NAMES: Record<string, string[]> = {
  'shop.dokon.uz': ['198.51.100.20', '198.51.100.21'],
  'lb.cloud.example': ['198.51.100.21', '198.51.100.22'],
  'other.dokon.uz': ['203.0.113.5'],
};
const lookup = async (host: string) => ({ records: NAMES[host] ?? [], failure: null });

test('a domain is ok when it leads where the name of the load balancer leads', async () => {
  assert.deepEqual(await checkDns('shop.dokon.uz', 'lb.cloud.example', lookup), { status: 'ok', records: NAMES['shop.dokon.uz'] });
  assert.equal((await checkDns('other.dokon.uz', 'lb.cloud.example', lookup)).status, 'mismatch');
  // The name of the load balancer leads nowhere: the domain cannot lead there either.
  assert.equal((await checkDns('shop.dokon.uz', 'gone.cloud.example', lookup)).status, 'mismatch');
  // An address is compared as before.
  assert.equal((await checkDns('shop.dokon.uz', '198.51.100.20', lookup)).status, 'ok');
  assert.equal((await checkDns('shop.dokon.uz', '203.0.113.5', lookup)).status, 'mismatch');
});
