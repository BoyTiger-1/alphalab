'use strict';
// One place that translates between AlphaLab's symbols (Yahoo style: BRK-B, BTC-USD) and Alpaca's
// (BRK.B for stocks; BTC/USD for crypto orders and data, BTCUSD in positions).

const CRYPTO = new Set(['BTC-USD', 'ETH-USD', 'SOL-USD', 'LTC-USD', 'ADA-USD', 'LINK-USD', 'AVAX-USD', 'DOGE-USD']);

const isCrypto = s => CRYPTO.has(s);

function toAlpacaOrder(s) {
  if (isCrypto(s)) return s.replace('-', '/');
  return s.replace(/-/g, '.');
}
function toAlpacaPosition(s) {
  if (isCrypto(s)) return s.replace('-', '');
  return s.replace(/-/g, '.');
}
function fromAlpaca(s, cls) {
  if (cls === 'crypto' || /\/USD$/.test(s) || (/USD$/.test(s) && CRYPTO.has(s.replace(/USD$/, '-USD')))) {
    return s.replace('/', '').replace(/USD$/, '-USD');
  }
  return s.replace(/\./g, '-');
}
// symbols the brain may produce that cannot be traded on Alpaca at all
const untradable = s => /[=^]/.test(s) || /\.NYB$/.test(s);

module.exports = { CRYPTO, isCrypto, toAlpacaOrder, toAlpacaPosition, fromAlpaca, untradable };
