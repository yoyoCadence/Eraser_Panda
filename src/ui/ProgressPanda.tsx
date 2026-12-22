import mark from './assets/panda-mark.png';
import head from './assets/panda-erase-head.webp';
import eraser from './assets/panda-erase-hands.webp';
import frames from './assets/panda-motion.webp';
import type { CLEAN_STEPS } from './engine';
import './progress-panda.css';

type Phase = (typeof CLEAN_STEPS)[number]['phase'] | 'pause';

export function ProgressPanda({ phase }: { phase: Phase }) {
  return (
    <div class="progress-panda" aria-hidden="true" data-testid="progress-panda" data-phase={phase}>
      <div class="panda-scene">
        {phase === 'pause' ? (
          <>
            <img class="panda-waiting" src={mark} alt="" />
            <span class="panda-pause" />
          </>
        ) : phase === 'remove' ? (
          <>
            <span class="panda-scuff" />
            <img class="panda-scrub-head" src={head} alt="" />
            <img class="panda-scrub-eraser" src={eraser} alt="" />
          </>
        ) : (
          <div class="panda-window">
            <img key={phase} class="panda-figure" src={frames} alt="" />
          </div>
        )}
      </div>
    </div>
  );
}
