import { describe, expect, it } from 'vitest';
import { createShop } from '../src/shop.js';
import { MemoryStore } from '../src/store.js';
import { FakePaystack, testConfig } from './fakes.js';

// 14 Dec: the agent said "not yet" at 2:30, then "wrong amount" at 2:32, and told the customer it
// hadn't really checked the first time. It had. These make sure every answer brings its own proof.
async function setup() {
  const clock = { now: new Date('2026-12-14T13:29:00.000Z') }; // 2:29pm in Lagos
  const paystack = new FakePaystack();
  const store = new MemoryStore();
  const shop = createShop({ paystack, store, config: testConfig, now: () => clock.now });
  const dress = paystack.addProduct({ name: 'Adire maxi dress', description: 'size M', price: 2150000 });
  const co = await shop.startCheckout({ itemId: dress, customerName: 'Tolu', customerPhone: '08031234567' });
  if (!co.ok) throw new Error('checkout should have worked');
  const at = (iso: string) => { clock.now = new Date(iso); };
  return { paystack, store, shop, ref: co.orderRef, at };
}

describe('order results carry what already happened', () => {
  it('the first check knows when the checkout was opened, and has no earlier check', async () => {
    const { shop, ref, at } = await setup();
    at('2026-12-14T13:30:00.000Z');
    const r = await shop.checkPayment({ orderRef: ref, forCustomer: true });
    expect(r.state).toBe('not_yet');
    expect(r.history).toContain('2:29pm');
    expect(r.history).not.toMatch(/checked/i);
  });

  it('not yet, then bounced: the second answer proves the first check was real', async () => {
    const { shop, store, ref, at } = await setup();
    at('2026-12-14T13:30:00.000Z');
    await shop.checkPayment({ orderRef: ref, forCustomer: true });
    await store.markRejected(ref, 'incorrect amount sent', '2026-12-14T13:32:00.000Z');
    at('2026-12-14T13:33:00.000Z');
    const r = await shop.checkPayment({ orderRef: ref, forCustomer: true });
    expect(r.state).toBe('rejected_wrong_amount');
    expect(r.history).toMatch(/checked with Paystack at 2:30pm/);
    expect(r.history).toMatch(/correct at the time/);
  });

  it('finding the order by phone carries the history too', async () => {
    const { shop, ref, at } = await setup();
    at('2026-12-14T13:30:00.000Z');
    await shop.checkPayment({ orderRef: ref, forCustomer: true });
    at('2026-12-14T13:34:00.000Z');
    const r = await shop.checkPayment({ customerPhone: '08031234567', forCustomer: true });
    expect(r.history).toMatch(/2:30pm/);
  });

  it("the webhook's own look at Paystack is not passed off as the agent's", async () => {
    const { shop, ref, at } = await setup();
    at('2026-12-14T13:30:00.000Z');
    await shop.checkPayment({ orderRef: ref });
    at('2026-12-14T13:31:00.000Z');
    const r = await shop.checkPayment({ orderRef: ref, forCustomer: true });
    expect(r.history).not.toMatch(/checked/i);
  });

  it('cancelling says when the checkout was opened', async () => {
    const { shop, ref, at } = await setup();
    at('2026-12-14T13:31:00.000Z');
    const r = await shop.cancelCheckout(ref);
    expect(r.state).toBe('cancelled');
    expect(r.history).toContain('2:29pm');
  });

  it('losing the history never costs the customer their answer', async () => {
    const { shop, store, ref } = await setup();
    store.lastCheck = async () => { throw new Error('redis is down'); };
    const r = await shop.checkPayment({ orderRef: ref, forCustomer: true });
    expect(r.state).toBe('not_yet');
  });
});

// same day, worse: asked to check again, the agent skipped the check and said the money had landed.
// so every answer needs something in it that only a real check can give.
describe('proof that a check really happened', () => {
  it('every check says when it was made', async () => {
    const { shop, ref, at } = await setup();
    at('2026-12-14T13:30:00.000Z');
    expect((await shop.checkPayment({ orderRef: ref, forCustomer: true })).checkedAtLagos).toBe('2:30pm');
    at('2026-12-14T13:35:00.000Z');
    expect((await shop.checkPayment({ orderRef: ref, forCustomer: true })).checkedAtLagos).toBe('2:35pm');
  });

  it("a paid order comes with Paystack's own receipt number, and keeps it", async () => {
    const { paystack, shop, ref } = await setup();
    paystack.pay(ref);
    const first = await shop.checkPayment({ orderRef: ref, forCustomer: true });
    expect(first.state).toBe('paid');
    expect(first.receipt).toMatch(/^\d+$/);
    const again = await shop.checkPayment({ orderRef: ref, forCustomer: true });
    expect(again.state).toBe('already_confirmed');
    expect(again.receipt).toBe(first.receipt);
  });

  it('an order confirmed by the webhook first still gives the customer a receipt', async () => {
    const { paystack, shop, ref } = await setup();
    paystack.pay(ref);
    await shop.checkPayment({ orderRef: ref }); // what the webhook does
    expect((await shop.checkPayment({ orderRef: ref, forCustomer: true })).receipt).toMatch(/^\d+$/);
  });

  it('nothing but a paid order ever has a receipt', async () => {
    const { shop, ref } = await setup();
    expect(await shop.checkPayment({ orderRef: ref, forCustomer: true })).not.toHaveProperty('receipt');
    expect(await shop.cancelCheckout(ref)).not.toHaveProperty('receipt');
  });
});
