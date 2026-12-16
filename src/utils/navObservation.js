const navDeadline = (timeoutMs = 15_000) =>
  performance.now() + Math.min(timeoutMs, 15_000);

// Bound reads, never a database commit: a losing promise can still finish.
const withNavDeadline = async (deadline, observe) => {
  const budget = deadline - performance.now();
  if (!(budget > 0)) throw new Error('Insufficient time for NAV observation');

  const controller = new AbortController();
  const expired = new Error('SUPRO observation timed out');
  const check = () => {
    if (controller.signal.aborted || performance.now() >= deadline) throw expired;
  };
  // The SDK cannot be cancelled. Guard both sides of each await so a late
  // result cannot start the next stage, even if the timer callback is delayed.
  const read = async (request) => {
    check();
    const result = await request(controller.signal);
    check();
    return result;
  };

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(expired), budget);
  });
  try {
    const result = await Promise.race([observe(read), timeout]);
    check();
    return result;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
};

module.exports = { navDeadline, withNavDeadline };
