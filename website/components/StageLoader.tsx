'use client';
import dynamic from 'next/dynamic';

// The 3D stage (three.js + React Three Fiber) loads after the text and buttons are on screen.
const Stage = dynamic(() => import('./stage/Stage'), { ssr: false });

export default function StageLoader() {
  return <Stage />;
}
