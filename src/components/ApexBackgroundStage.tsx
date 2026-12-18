import { useEffect, useRef } from 'react';

declare global {
  interface Window {
    ApexAnimatedBg?: {
      init: (el: HTMLElement) => unknown;
      initAll: (root?: Document | HTMLElement) => void;
      destroy: (el: HTMLElement) => void;
    };
  }
}

export function ApexBackgroundStage() {
  const stageRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;

    if (videoRef.current) {
      videoRef.current.muted = true;
      videoRef.current.defaultMuted = true;
    }

    let cancelled = false;
    let pollTimer: number | undefined;

    const mountAnimator = () => {
      if (cancelled || !stageEl) return false;
      if (window.ApexAnimatedBg) {
        window.ApexAnimatedBg.init(stageEl);
        return true;
      }
      return false;
    };

    if (!mountAnimator()) {
      pollTimer = window.setInterval(() => {
        if (mountAnimator() && pollTimer !== undefined) {
          window.clearInterval(pollTimer);
          pollTimer = undefined;
        }
      }, 50);
    }

    return () => {
      cancelled = true;
      if (pollTimer !== undefined) {
        window.clearInterval(pollTimer);
      }
      window.ApexAnimatedBg?.destroy(stageEl);
    };
  }, []);

  return (
    <div ref={stageRef} className="apex-bg-stage" aria-hidden="true">
      <video
        ref={videoRef}
        className="apex-bg-video"
        autoPlay
        loop
        muted
        playsInline
        poster="/images/apex-footballer-bg.jpg"
      >
        <source src="/videos/apex-footballer-loop.mp4" type="video/mp4" />
      </video>
      <canvas className="apex-bg-canvas" aria-hidden="true" />
      <div className="apex-bg-vignette" />
    </div>
  );
}
