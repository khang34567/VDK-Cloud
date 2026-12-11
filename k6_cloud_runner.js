import http from 'k6/http';
import { sleep } from 'k6';
import { Counter } from 'k6/metrics';

// Bộ đếm phân loại mã phản hồi HTTP
const c200 = new Counter('custom_200_ok');
const c429 = new Counter('custom_429_rl');
const c5xx = new Counter('custom_5xx_err');
const cOther = new Counter('custom_other_status');

// Đọc biến môi trường từ GitHub Actions
const TARGET_URL = (__ENV.TARGET_URL || '').trim();
const MODE = (__ENV.MODE || 'constant_rps').trim();
const VUS = Math.max(1, parseInt(__ENV.VUS || '50', 10) || 50);
const RPS = Math.max(1, parseInt(__ENV.RPS || '50', 10) || 50);
const DURATION = (__ENV.DURATION || '30s').trim();
const ITERATIONS = Math.max(1, parseInt(__ENV.ITERATIONS || '500', 10) || 500);
const NOCACHE = (__ENV.NOCACHE || 'true').toLowerCase() === 'true';

const USER_AGENTS = [
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
];

function buildOptions() {
  const base = {
    discardResponseBodies: true,
    insecureSkipTLSVerify: true,
  };

  switch (MODE) {
    case 'fixed_requests':
      base.scenarios = {
        fixed_requests: {
          executor: 'shared-iterations',
          vus: Math.min(VUS, ITERATIONS),
          iterations: ITERATIONS,
          maxDuration: '30m',
        },
      };
      break;

    case 'spike': {
      const lowVu = Math.max(1, Math.floor(VUS * 0.1));
      base.stages = [
        { duration: '10s', target: lowVu },
        { duration: '10s', target: VUS },
        { duration: DURATION, target: VUS },
        { duration: '10s', target: 0 },
      ];
      break;
    }

    case 'soak':
      base.stages = [
        { duration: '15s', target: VUS },
        { duration: DURATION, target: VUS },
        { duration: '15s', target: 0 },
      ];
      break;

    case 'constant_rps':
    default: {
      const preVus = Math.max(10, Math.min(VUS, RPS * 2));
      const maxVus = Math.max(preVus, VUS, RPS * 3);
      base.scenarios = {
        constant_rps: {
          executor: 'constant-arrival-rate',
          rate: RPS,
          timeUnit: '1s',
          duration: DURATION,
          preAllocatedVUs: preVus,
          maxVUs: maxVus,
        },
      };
      break;
    }
  }

  return base;
}

export const options = buildOptions();

export default function () {
  if (!TARGET_URL) {
    throw new Error('Thiếu biến môi trường TARGET_URL.');
  }

  const sep = TARGET_URL.includes('?') ? '&' : '?';
  const url = NOCACHE
    ? `${TARGET_URL}${sep}test_id=${Math.floor(Math.random() * 10000000)}`
    : TARGET_URL;

  const res = http.get(url, {
    headers: {
      'User-Agent': USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)],
    },
    timeout: '10s',
  });

  if (res.status === 200) {
    c200.add(1);
  } else if (res.status === 429) {
    c429.add(1);
  } else if (res.status >= 500 || res.status === 0) {
    c5xx.add(1);
  } else {
    cOther.add(1);
  }

  if (MODE === 'soak') {
    sleep(0.2);
  }
}
