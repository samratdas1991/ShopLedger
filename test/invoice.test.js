const assert = require('node:assert/strict');
const test = require('node:test');
const invoice = require('../lib/invoice');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');

function billedOrder(items, coupon = '') {
  const db = { nextOrderId: 1001, orders: [] };
  const { subtotal, discount, tax, total } = pricing.computeTotals(items, coupon);
  return orders.add(db, {
    date: '2021-11-15', items, coupon, subtotal, discount, tax, total
  });
}

test('printable invoice matches the billed total and GST for the reproduced order', () => {
  const order = billedOrder([
    { name: 'Basmati Rice', hsn: '1006', price: 640, qty: 1 },
    { name: 'Table Butter', hsn: '0405', price: 260, qty: 1 }
  ], 'SAVE10');
  assert.equal(order.total, 866.88);
  assert.equal(order.tax, 56.88);

  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(figures.total, 866.88);
  assert.equal(figures.tax, 56.88);
  assert.equal(figures.cgst, 28.44);
  assert.equal(figures.sgst, 28.44);
  assert.deepEqual(figures.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 28.8], [12, 28.08]
  ]);

  const html = invoice.render(order);
  assert.match(html, /Invoice Total<\/td><td class="r">₹866\.88/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹56\.88/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('an order at the default GST rate with no coupon reconciles', () => {
  const order = billedOrder([{ name: 'Tea', hsn: '0902', price: 50, qty: 2 }]);
  assert.equal(order.total, 118);
  assert.deepEqual(invoice.computeInvoiceFigures(order), {
    subtotal: 100,
    discount: 0,
    tax: 18,
    cgst: 9,
    sgst: 9,
    total: 118,
    rows: [{
      name: 'Tea', sku: '-', hsn: '0902', qty: 2, price: 50,
      gstPercent: 18, line: 100, lineTax: 18
    }]
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice uses both HSN slabs and the capped percentage coupon', () => {
  const order = billedOrder([
    { name: 'Rice', hsn: '1006', price: 1000, qty: 1 },
    { name: 'Ghee', hsn: '0405', price: 500, qty: 2 }
  ], 'SAVE10');

  assert.equal(order.discount, 150);
  assert.equal(order.tax, 157.25);
  assert.equal(order.total, 2007.25);

  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 46.25], [12, 111]
  ]);
  assert.equal(figures.subtotal, 2000);
  assert.equal(figures.discount, 150);
  assert.equal(figures.tax, 157.25);
  assert.equal(figures.cgst, 78.63);
  assert.equal(figures.sgst, 78.62);
  assert.equal(figures.total, 2007.25);

  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  const reconciliation = reports.getGstReconciliation({ orders: [order] });
  assert.equal(reconciliation.mismatchCount, 0);
  assert.equal(reconciliation.rows[0].matched, true);
  assert.equal(reconciliation.rows[0].delta, 0);
});

test('invoice computes GST after applying a flat coupon', () => {
  const order = billedOrder([{ name: 'Tea', hsn: '0902', price: 400, qty: 1 }], 'FLAT50');
  const figures = invoice.computeInvoiceFigures(order);
  assert.equal(order.discount, 50);
  assert.equal(order.tax, 63);
  assert.equal(order.total, 413);
  assert.equal(figures.discount, 50);
  assert.equal(figures.tax, 63);
  assert.equal(figures.total, 413);
});

test('legacy invoice skips an expired coupon below its minimum', () => {
  const item = { name: 'Tea', price: 100, qty: 1 };
  const figures = invoice.computeInvoiceFigures({ items: [item], coupon: 'DIWALI20' });
  assert.equal(figures.tax, 18);
  assert.equal(figures.discount, 0);
  assert.equal(figures.total, 118);
});

test('invoice uses the billing interpretation of percentage, decimal, and zero GST rates', () => {
  const order = billedOrder([
    { name: 'Rice', price: 100, qty: 1, gstRate: 5 },
    { name: 'Ghee', price: 100, qty: 1, gstRate: 0.12 },
    { name: 'Zero-rated item', price: 100, qty: 1, gstRate: 0 }
  ]);
  assert.equal(order.tax, 17);
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 5], [12, 12], [0, 0]
  ]);
  assert.equal(figures.tax, 17);
  assert.equal(figures.total, 317);
});

test('invoice sums rounded line tax like billing', () => {
  const order = billedOrder([
    { name: 'First item', price: 0.03, qty: 1 },
    { name: 'Second item', price: 0.03, qty: 1 }
  ]);
  assert.equal(order.tax, 0.02);
  assert.equal(order.total, 0.08);
  const figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures.rows.map(({ lineTax }) => lineTax), [0.01, 0.01]);
  assert.equal(figures.tax, 0.02);
  assert.equal(figures.cgst, 0.01);
  assert.equal(figures.sgst, 0.01);
  assert.equal(figures.total, 0.08);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice assigns odd-paisa GST to CGST like billing', () => {
  const items = [{ name: 'Rice', price: 0.14, qty: 1, gstRate: 5 }];
  const billed = pricing.computeTotals(items, '');
  assert.equal(billed.cgst, 0.01);
  assert.equal(billed.sgst, 0);

  const figures = invoice.computeInvoiceFigures(billedOrder(items));
  assert.equal(figures.tax, 0.01);
  assert.equal(figures.cgst, 0.01);
  assert.equal(figures.sgst, 0);
  assert.equal(figures.total, billed.total);
});
