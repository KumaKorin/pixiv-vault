import { useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';

interface Props {
  zipFileId: number;
  framesFileId: number;
}

interface FrameMeta {
  file: string;
  delay: number;
}

export function UgoiraCanvasPlayer({ zipFileId, framesFileId }: Props) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [status, setStatus] = useState<'loading' | 'playing' | 'error'>('loading');
  const [errMsg, setErrMsg] = useState('');

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const objectUrls: string[] = [];

    async function loadAndPlay() {
      try {
        setStatus('loading');
        const [framesRes, zipRes] = await Promise.all([
          fetch(`/api/files/${framesFileId}/content`),
          fetch(`/api/files/${zipFileId}/content`),
        ]);
        if (!framesRes.ok || !zipRes.ok) {
          throw new Error('Failed to load ugoira assets');
        }

        const frames: FrameMeta[] = await framesRes.json();
        const zipBuf = await zipRes.arrayBuffer();
        const zip = await JSZip.loadAsync(zipBuf);

        const loadedFrames: Array<{ img: HTMLImageElement; delay: number }> = [];
        for (const f of frames) {
          const entry = zip.file(f.file);
          if (!entry) continue;
          const blob = await entry.async('blob');
          const url = URL.createObjectURL(blob);
          objectUrls.push(url);
          const img = new Image();
          img.src = url;
          await new Promise<void>((resolve, reject) => {
            img.onload = () => resolve();
            img.onerror = () => reject(new Error(`Failed to decode frame ${f.file}`));
          });
          loadedFrames.push({ img, delay: f.delay || 60 });
        }

        if (cancelled || loadedFrames.length === 0) return;

        const canvas = canvasRef.current;
        if (!canvas) return;
        canvas.width = loadedFrames[0].img.naturalWidth;
        canvas.height = loadedFrames[0].img.naturalHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        setStatus('playing');
        let idx = 0;

        const drawNext = () => {
          if (cancelled) return;
          const current = loadedFrames[idx];
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(current.img, 0, 0);
          idx = (idx + 1) % loadedFrames.length;
          timer = window.setTimeout(drawNext, current.delay);
        };

        drawNext();
      } catch (err) {
        if (!cancelled) {
          setStatus('error');
          setErrMsg((err as Error).message);
        }
      }
    }

    loadAndPlay();

    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
      objectUrls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [zipFileId, framesFileId]);

  return (
    <div className="relative flex min-w-0 flex-col items-center justify-center overflow-hidden rounded-xl bg-[#181818] p-2 sm:p-3">
      {status === 'loading' && (
        <div className="py-12 text-center text-sm text-neutral-400">正在解压并加载原生 Ugoira 帧序列...</div>
      )}
      {status === 'error' && (
        <div className="break-words py-12 text-center text-sm text-rose-400">原生播放加载失败：{errMsg}</div>
      )}
      <canvas
        ref={canvasRef}
        className={`h-auto max-h-[75vh] w-auto max-w-full rounded-lg object-contain ${status === 'playing' ? 'block' : 'hidden'}`}
      />
    </div>
  );
}
