import { useEffect, useRef } from 'react';
import * as THREE from 'three';

interface Props {
  active?: boolean;
  auditing?: boolean;
  alertCount?: number;
  variant?: 'hero' | 'telemetry';
  className?: string;
}

export function ThreeHeroScene({
  active = true,
  auditing = false,
  alertCount = 0,
  variant = 'hero',
  className = '',
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const stateRef = useRef({ active, auditing, alertCount });
  const reduceMotionRef = useRef(false);
  const loopControlRef = useRef<{ kick?: () => void }>({});
  stateRef.current = { active, auditing, alertCount };

  useEffect(() => {
    loopControlRef.current.kick?.();
  }, [active, auditing, alertCount]);

  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;

    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    reduceMotionRef.current = motionQuery.matches;
    let renderer: THREE.WebGLRenderer | null = null;
    try {
      renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: 'high-performance' });
    } catch {
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);
    const canvas = renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    host.appendChild(canvas);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
    const baseCamZ = variant === 'telemetry' ? 5.9 : 5.2;
    camera.position.set(0, 0, baseCamZ);

    const root = new THREE.Group();
    scene.add(root);

    const outerGeo = new THREE.IcosahedronGeometry(1.16, 1);
    const outerEdges = new THREE.EdgesGeometry(outerGeo);
    const outerMat = new THREE.LineBasicMaterial({
      color: 0xcfdbd5,
      transparent: true,
      opacity: variant === 'telemetry' ? 0.58 : 0.48,
    });
    const outerMesh = new THREE.LineSegments(outerEdges, outerMat);
    root.add(outerMesh);

    const innerGeo = new THREE.OctahedronGeometry(0.6, 1);
    const coreSolid = new THREE.Mesh(
      innerGeo,
      new THREE.MeshBasicMaterial({
        color: 0x333533,
        transparent: true,
        opacity: 0.9,
      })
    );
    const coreWire = new THREE.LineSegments(
      new THREE.EdgesGeometry(innerGeo),
      new THREE.LineBasicMaterial({
        color: 0xf5cb5c,
        transparent: true,
        opacity: 0.95,
      })
    );
    const coreGroup = new THREE.Group();
    coreGroup.add(coreSolid, coreWire);
    root.add(coreGroup);

    const ringGeoA = new THREE.TorusGeometry(0.95, 0.016, 12, 80);
    const ringMatA = new THREE.MeshBasicMaterial({
      color: 0xf5cb5c,
      transparent: true,
      opacity: 0.88,
    });
    const ringA = new THREE.Mesh(ringGeoA, ringMatA);
    ringA.rotation.x = Math.PI / 2.6;
    ringA.rotation.y = 0.45;
    root.add(ringA);

    const ringGeoB = new THREE.TorusGeometry(1.32, 0.011, 10, 96);
    const ringMatB = new THREE.MeshBasicMaterial({
      color: 0xcfdbd5,
      transparent: true,
      opacity: 0.42,
    });
    const ringB = new THREE.Mesh(ringGeoB, ringMatB);
    ringB.rotation.x = -Math.PI / 3;
    ringB.rotation.z = 0.7;
    root.add(ringB);

    const count = 36;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const phi = Math.acos(1 - (2 * (i + 0.5)) / count);
      const theta = Math.PI * (1 + Math.sqrt(5)) * i;
      const r = 1.24 + (i % 3) * 0.11;
      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
      positions[i * 3 + 2] = r * Math.cos(phi);
    }
    const ptsGeo = new THREE.BufferGeometry();
    ptsGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const ptsMat = new THREE.PointsMaterial({
      color: 0xf5cb5c,
      size: 0.075,
      transparent: true,
      opacity: 0.9,
    });
    const points = new THREE.Points(ptsGeo, ptsMat);
    root.add(points);

    const resize = () => {
      const w = Math.max(1, host.clientWidth);
      const h = Math.max(1, host.clientHeight);
      const aspect = w / h;
      camera.aspect = aspect;
      // Pull camera back automatically if box becomes narrower than 1:1 so edges never clip
      camera.position.z = aspect < 1 ? baseCamZ / aspect : baseCamZ;
      camera.updateProjectionMatrix();
      renderer?.setSize(w, h, false);
      renderer?.render(scene, camera);
    };
    resize();

    const ro = new ResizeObserver(resize);
    ro.observe(host);

    const pointer = { x: 0, y: 0, tx: 0, ty: 0 };
    const shouldAnimate = () =>
      stateRef.current.active && stateRef.current.auditing && !reduceMotionRef.current;

    const onMove = (e: PointerEvent) => {
      if (!shouldAnimate()) return;
      const rect = host.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      pointer.tx = ((e.clientX - rect.left) / rect.width - 0.5) * 0.55;
      pointer.ty = ((e.clientY - rect.top) / rect.height - 0.5) * 0.4;
    };
    window.addEventListener('pointermove', onMove, { passive: true });

    let raf = 0;
    let last = performance.now();
    let elapsed = 0;
    let pulseScale = 1;
    let disposed = false;

    const applyVisualState = (animateMotion: boolean) => {
      const { auditing: isAuditing, alertCount: alerts } = stateRef.current;
      outerMat.opacity = isAuditing ? 0.72 : 0.48;
      ptsMat.color.setHex(alerts > 0 && isAuditing ? 0xff7b6b : 0xf5cb5c);
      if (!animateMotion) {
        pulseScale = 1;
        coreGroup.scale.setScalar(1);
      }
    };

    const renderFrame = (now: number) => {
      if (disposed) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
      last = now;

      const animateMotion = shouldAnimate();
      const { auditing: isAuditing } = stateRef.current;
      if (animateMotion) {
        const speed = isAuditing ? 2.6 : 1;
        elapsed += dt * speed;

        pointer.x += (pointer.tx - pointer.x) * 0.08;
        pointer.y += (pointer.ty - pointer.y) * 0.08;

        root.rotation.y = elapsed * 0.28 + pointer.x;
        root.rotation.x = Math.sin(elapsed * 0.45) * 0.14 + pointer.y;

        outerMesh.rotation.z = -elapsed * 0.16;
        coreGroup.rotation.y = -elapsed * 0.65;
        coreGroup.rotation.x = elapsed * 0.35;

        const targetPulse = isAuditing
          ? 1 + Math.sin(elapsed * 4.5) * 0.08
          : 1 + Math.sin(elapsed * 1.4) * 0.025;
        pulseScale += (targetPulse - pulseScale) * 0.15;
        coreGroup.scale.setScalar(pulseScale);

        ringA.rotation.z = elapsed * 0.9;
        ringB.rotation.y = -elapsed * 0.52;
        points.rotation.y = elapsed * 0.22;
      }

      applyVisualState(animateMotion);
      renderer?.render(scene, camera);

      if (animateMotion) {
        raf = requestAnimationFrame(renderFrame);
      } else {
        raf = 0;
      }
    };

    loopControlRef.current.kick = () => {
      if (disposed) return;
      if (shouldAnimate()) {
        if (!raf) {
          last = performance.now();
          raf = requestAnimationFrame(renderFrame);
        }
      } else {
        if (raf) {
          cancelAnimationFrame(raf);
          raf = 0;
        }
        applyVisualState(false);
        renderer?.render(scene, camera);
      }
    };

    const onMotionChange = (event: MediaQueryListEvent) => {
      reduceMotionRef.current = event.matches;
      loopControlRef.current.kick?.();
    };
    motionQuery.addEventListener('change', onMotionChange);

    renderFrame(last);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      motionQuery.removeEventListener('change', onMotionChange);
      window.removeEventListener('pointermove', onMove);
      ro.disconnect();
      outerGeo.dispose();
      outerEdges.dispose();
      outerMat.dispose();
      innerGeo.dispose();
      coreSolid.geometry.dispose();
      (coreSolid.material as THREE.Material).dispose();
      coreWire.geometry.dispose();
      (coreWire.material as THREE.Material).dispose();
      ringGeoA.dispose();
      ringMatA.dispose();
      ringGeoB.dispose();
      ringMatB.dispose();
      ptsGeo.dispose();
      ptsMat.dispose();
      renderer?.dispose();
      if (canvas.parentNode === host) host.removeChild(canvas);
    };
  }, [variant]);

  return <div ref={containerRef} className={`three-scene-layer ${className}`} aria-hidden="true" />;
}
