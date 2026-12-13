'use strict';
// 中継役 (Cloudflare Workers) の URL。空のままなら中継役なしで動く (その場の最新取得・ロック画面の通知が使えないだけ)
const RELAY_URL = 'https://vcr-relay.vcr-relayikleirworkersdev.workers.dev';
