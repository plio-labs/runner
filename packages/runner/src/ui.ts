import pc from 'picocolors';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** "4m 05s", "58s", "1h 12m". */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * A line that redraws in place while something is awaited. Without a terminal to redraw on, the
 * text prints once. Returns the function that clears it.
 */
export function spinner(text: () => string): () => void {
  if (!process.stdout.isTTY) {
    console.log(`  ${text()}`);
    return () => {};
  }
  let frame = 0;
  const draw = () => process.stdout.write(`\r\x1b[2K  ${pc.cyan(FRAMES[frame++ % FRAMES.length]!)} ${text()}`);
  draw();
  const timer = setInterval(draw, 100);
  return () => {
    clearInterval(timer);
    process.stdout.write('\r\x1b[2K');
  };
}
