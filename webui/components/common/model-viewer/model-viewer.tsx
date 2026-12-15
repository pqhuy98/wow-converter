'use client';

import { downloadAssetsZip } from '@api/download';
import mdlx from '@pqhuy98/mdx-m3-viewer/dist/cjs/utils/mdlx';
import blpHandler from '@pqhuy98/mdx-m3-viewer/dist/cjs/viewer/handlers/blp/handler';
import Camera from '@pqhuy98/mdx-m3-viewer/dist/cjs/viewer/handlers/mdx/camera';
import mdxHandler from '@pqhuy98/mdx-m3-viewer/dist/cjs/viewer/handlers/mdx/handler';
import MdxModel from '@pqhuy98/mdx-m3-viewer/dist/cjs/viewer/handlers/mdx/model';
import MdxModelInstance from '@pqhuy98/mdx-m3-viewer/dist/cjs/viewer/handlers/mdx/modelinstance';
import Sequence from '@pqhuy98/mdx-m3-viewer/dist/cjs/viewer/handlers/mdx/sequence';
import Scene from '@pqhuy98/mdx-m3-viewer/dist/cjs/viewer/scene';
import ModelViewer from '@pqhuy98/mdx-m3-viewer/dist/cjs/viewer/viewer';
import { vec3 } from 'gl-matrix';
import { Download, ExternalLink, Mouse } from 'lucide-react';
import {
  useEffect, useMemo, useRef, useState, useSyncExternalStore,
} from 'react';

import { Button } from '@/components/ui/button';

import { useServerConfig } from '../../server-config';
import { TooltipHelp } from '../tooltip-help';
import { CutBox, cutBoxFromInstanceBounds, CutBoxOrthoView } from './cut-box-view';
import {
  type ExtentBox, frameReferenceCamera, frameShotCamera, readMdxExtents,
  type ShotCameraReference, type ShotExtents, usefulExtent,
} from './shot-frame';
import { freezeShotPose, settleShotPose } from './shot-pose';

declare global {
  interface Window {
    __shotView?: (name: string, reference?: ShotCameraReference) => string
    __shotWarmup?: (seconds: number) => void
  }
}

interface ModelViewerProps {
  animationHeaderAction?: React.ReactNode
  animationList?: React.ReactNode
  canvasOverlay?: React.ReactNode
  modelRevision?: number
  playbackSelection?: { name: string; index?: number; revision: number }
  onSequenceChange?: (index: number) => void
  modelPath?: string
  wowModelPath?: string
  wowSkinId?: string
  /** When unchanged across reloads (e.g. skin swap), orbit camera is preserved. */
  cameraSessionKey?: string
  alwaysFullscreen?: boolean
  hostWindowFocused?: boolean
  source?: 'export' | 'browse'
  /** Headless capture: hide chrome, frame the model, set `dataset.viewerReady` when drawn. */
  shot?: boolean
  /** Sequence name for shot mode. Defaults to Stand. */
  shotSequence?: string
  localFiles?: {
    read(path: string): Promise<ArrayBuffer>
    copyText(text: string): Promise<void>
    link: string
    onError(message: string): void
  }
}

// Normalises backslashes to forward slashes for safe URL usage
const normalizePath = (p: string) => p.replace(/\\+/g, '/').replace(/\/+/, '/');

function formatLoadedSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)}KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)}MB`;
  return `${(mb / 1024).toFixed(1)}GB`;
}

const MAX_DISTANCE = 2000000;
const FAR_CLIP_PLANE = 100_000_000;

function subscribeToFocus(update: () => void) {
  window.addEventListener('focus', update);
  window.addEventListener('blur', update);
  document.addEventListener('visibilitychange', update);
  return () => {
    window.removeEventListener('focus', update);
    window.removeEventListener('blur', update);
    document.removeEventListener('visibilitychange', update);
  };
}

export default function ModelViewerUi({
  modelPath, wowModelPath, wowSkinId, modelRevision, cameraSessionKey, alwaysFullscreen, hostWindowFocused, source, shot, shotSequence, onSequenceChange, animationHeaderAction, animationList, canvasOverlay, playbackSelection, localFiles,
}: ModelViewerProps) {
  const renderActive = useSyncExternalStore(subscribeToFocus,
    () => !document.hidden && (hostWindowFocused ?? document.hasFocus()), () => false);
  const serverConfig = useServerConfig();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasContainerRef = useRef<HTMLDivElement | null>(null);
  const [sequences, setSequences] = useState<Sequence[]>([]);
  const [currentSeq, setCurrentSeq] = useState<number>(0);

  const instanceRef = useRef<MdxModelInstance | null>(null);
  const modelRef = useRef<MdxModel | null>(null);
  const sceneRef = useRef<Scene | null>(null);
  const vecHeap = vec3.create();

  const [viewer, setViewer] = useState<ModelViewer | null>(null);
  // Collision toggling and primitive refs
  const [collisionsVisible, setCollisionsVisible] = useState(false);
  const collisionInstancesRef = useRef<MdxModelInstance[]>([]);
  const boxModelRef = useRef<MdxModel | undefined>(undefined);
  const sphereModelRef = useRef<MdxModel | undefined>(undefined);
  const cutBoxModelRef = useRef<MdxModel | undefined>(undefined);
  const primsReadyRef = useRef<Promise<void> | undefined>(undefined);
  const loadRequestIdRef = useRef(0);
  const [gridVisible, setGridVisible] = useState(true);
  const gridInstancesRef = useRef<MdxModelInstance[]>([]);
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [currentCamera, setCurrentCamera] = useState<number | null>(null);
  const cutBoxOverlayRef = useRef<MdxModelInstance | null>(null);
  const orbitCameraRef = useRef({
    sessionKey: '',
    horizontalAngle: 0,
    verticalAngle: Math.PI / 6,
    distance: 500,
    target: vec3.create(),
  });
  const animationSessionRef = useRef({
    sessionKey: '',
    sequenceIndex: 0,
    sequenceName: '',
  });
  const modelCameraSessionRef = useRef({
    sessionKey: '',
    cameraIndex: null as number | null,
    cameraName: '',
  });

  const applyModelCameraIndex = (idx: number): boolean => {
    const scene = sceneRef.current;
    const model = modelRef.current;
    const canvas = canvasRef.current;
    if (!scene || !model || !canvas) return false;
    const cam = model.cameras[idx];
    if (!cam) return false;
    const width = canvas.width || canvas.clientWidth || 1;
    const height = canvas.height || canvas.clientHeight || 1;
    const aspect = width / Math.max(1, height);
    try {
      scene.camera.perspective(
        cam.fieldOfView,
        aspect,
        cam.nearClippingPlane,
        FAR_CLIP_PLANE,
      );
      const from = vec3.fromValues(cam.position[0], cam.position[1], cam.position[2]);
      const to = vec3.fromValues(cam.targetPosition[0], cam.targetPosition[1], cam.targetPosition[2]);
      scene.camera.moveToAndFace(from, to, [0, 0, 1]);
      setCurrentCamera(idx);
      if (cameraSessionKey) {
        const mc = modelCameraSessionRef.current;
        mc.sessionKey = cameraSessionKey;
        mc.cameraIndex = idx;
        mc.cameraName = cam.name ?? '';
      }
      return true;
    } catch (e) {
      console.error('Failed to set camera', e);
      return false;
    }
  };

  const syncOrbitCameraSelection = () => {
    if (cameraSessionKey) {
      const mc = modelCameraSessionRef.current;
      mc.sessionKey = cameraSessionKey;
      mc.cameraIndex = null;
      mc.cameraName = '';
    }
    setCurrentCamera(null);
  };

  const resizeViewerToCanvas = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const container = canvasContainerRef.current ?? canvas;
    const width = Math.max(1, Math.floor(container.clientWidth));
    const height = Math.max(1, Math.floor(container.clientHeight));

    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;

    const scene = sceneRef.current;
    if (!scene) return;
    scene.viewport[2] = width;
    scene.viewport[3] = height;

    const cam = scene.camera;
    const aspect = width / Math.max(1, height);
    try {
      cam.perspective(cam.fov, aspect, cam.nearClipPlane, FAR_CLIP_PLANE);
    } catch {
      // ignore
    }
  };

  // Keep the 3D canvas backing resolution in sync with layout changes (e.g. toggling Cut Box).
  useEffect(() => {
    const el = canvasContainerRef.current;
    if (!el) return undefined;

    let raf = 0;
    const schedule = () => {
      if (raf) cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => resizeViewerToCanvas());
    };

    const ro = new ResizeObserver(schedule);
    ro.observe(el);
    schedule();
    window.addEventListener('resize', schedule);

    return () => {
      window.removeEventListener('resize', schedule);
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, []);

  // Track loaded asset files for download
  const baseUrlRef = useRef<string>('/api/assets');
  const shotExtentsRef = useRef<ShotExtents | null>(null);
  const shotPoseRef = useRef<{ inst: MdxModelInstance; seq: number } | null>(null);
  const loadedFilesRef = useRef<Map<string, number>>(new Map());
  const [loadedCount, setLoadedCount] = useState<number>(0);
  const [loadedBytes, setLoadedBytes] = useState<number>(0);
  useEffect(() => {
    baseUrlRef.current = source === 'browse' ? '/api/browse-assets' : '/api/assets';
  }, [source]);
  useEffect(() => {
    if (!canvasRef.current) return undefined;
    const viewer = new ModelViewer(canvasRef.current);
    viewer.addHandler(mdxHandler);
    viewer.addHandler(blpHandler);
    setViewer(viewer);

    // Prepare primitive models for collision visualization
    primsReadyRef.current = (async () => {
      try {
        const [boxM, sphereM, cutBoxM] = await Promise.all([
          mdlx.createPrimitive(viewer, mdlx.primitives.createUnitCube(), { lines: true }),
          mdlx.createPrimitive(viewer, mdlx.primitives.createUnitSphere(12, 12), { lines: true }),
          mdlx.createPrimitive(
            viewer,
            mdlx.primitives.createUnitCube(),
            // Solid (opaque) cube used as a cut region preview (occludes what's inside).
            { color: new Float32Array([0.95, 0.85, 0.15, 0.5]), twoSided: true },
          ),
        ]);
        boxModelRef.current = boxM;
        sphereModelRef.current = sphereM;
        cutBoxModelRef.current = cutBoxM;
      } catch (e) {
        // Fallbacks handled above; ignore
      }
    })();

    viewer.on('loadstart', (e) => {
      console.log(`[Viewer] Loading ${String(e.fetchUrl ?? '')}`);
    });

    viewer.on('loadend', (e) => {
      console.log(`[Viewer] Loaded ${e.fetchUrl}`);
    });

    viewer.on('error', (e) => {
      if (e.fetchUrl) {
        console.error(`[Viewer] ${e.error}: ${e.fetchUrl}`);
      } else {
        console.error(`[Viewer] ${e.error}: ${e.reason}`);
      }
    });

    const canvas = canvasRef.current;
    const preventMenu = (event: Event) => event.preventDefault();
    canvas.addEventListener('contextmenu', preventMenu);
    return () => canvas.removeEventListener('contextmenu', preventMenu);
  }, [canvasRef.current]);

  useEffect(() => {
    if (!viewer || !renderActive) return undefined;
    let animationFrameId: number;
    let lastTime = performance.now();
    const step = () => {
      const now = performance.now();
      const dt = now - lastTime;
      lastTime = now;
      viewer.updateAndRender(dt);
      animationFrameId = requestAnimationFrame(step);
    };
    animationFrameId = requestAnimationFrame(step);
    return () => cancelAnimationFrame(animationFrameId);
  }, [viewer, renderActive]);

  useEffect(() => {
    if (!modelPath || !canvasRef.current || !viewer) return undefined;

    // references for cleanup
    const canvas = canvasRef.current;
    const requestId = ++loadRequestIdRef.current;
    setSequences([]);
    loadedFilesRef.current = new Map();
    shotPoseRef.current = null;
    if (shot) delete document.documentElement.dataset.viewerReady;

    viewer.clear();
    const scene = viewer.addScene();
    scene.color.fill(0.15);
    const camera = scene.camera;
    sceneRef.current = scene;
    camera.perspective(camera.fov, camera.aspect, camera.nearClipPlane, FAR_CLIP_PLANE);
    resizeViewerToCanvas();

    setLoadedCount(0);
    setLoadedBytes(0);
    if (!shot) {
      void (async () => {
        const gridInsts = await createGridModel(viewer, scene, 50, 128);
        gridInstancesRef.current = gridInsts;
      })();
    }
    let cancelled = false;
    let onMouseDown: ((e: MouseEvent) => void) | null = null;
    let onMouseMove: ((e: MouseEvent) => void) | null = null;
    let onMouseUp: ((e: MouseEvent) => void) | null = null;
    let onWheel: ((e: WheelEvent) => void) | null = null;
    let onTouchStart: ((e: TouchEvent) => void) | null = null;
    let onTouchMove: ((e: TouchEvent) => void) | null = null;
    let onTouchEnd: ((e: TouchEvent) => void) | null = null;

    let modelInstance: MdxModelInstance | null = null;

    void (async () => {
      // Ensure collision primitives are ready before loading shapes
      if (primsReadyRef.current) {
        try { await primsReadyRef.current; } catch {
          // ignore
        }
      }
      // Deduplicate asset requests and count each path once per model load.
      const base = baseUrlRef.current;
      const readAsset = localFiles?.read ?? (async (path: string, fresh?: boolean) => {
        const url = `${base}/${path}`;
        const response = await fetch(url, fresh ? { cache: 'no-store' } : undefined);
        if (!response.ok) throw new Error(`${response.status} ${url}`);
        return response.arrayBuffer();
      });
      const modelAsset = normalizePath(modelPath);
      const inflight = new Map<string, Promise<ArrayBuffer | undefined>>();
      let pendingPathRequests = 0;
      let releasePendingPathRequests: (() => void) | undefined;
      const releasePathRequest = () => {
        pendingPathRequests--;
        if (pendingPathRequests === 0) {
          releasePendingPathRequests?.();
          releasePendingPathRequests = undefined;
        }
      };
      const pathSolver = (src: unknown) => {
        const rel = normalizePath(String(src));
        if (localFiles && !rel) return undefined;
        let pending = inflight.get(rel);
        if (!pending) {
          pending = readAsset(rel, rel === modelAsset).then((buf) => {
            if (!cancelled && loadRequestIdRef.current === requestId) {
              const files = loadedFilesRef.current;
              if (!files.has(rel)) {
                files.set(rel, buf.byteLength);
                let total = 0;
                for (const n of files.values()) total += n;
                setLoadedCount(files.size);
                setLoadedBytes(total);
              }
            }
            return buf;
          }, (error: unknown) => {
            if (!localFiles || rel === modelAsset) throw error;
            // The MDX library treats an absent resource as optional but does not catch rejected texture loads.
            console.warn(`Could not load model dependency: ${rel}`, error);
            return undefined;
          });
          inflight.set(rel, pending);
        }
        // viewer.load() awaits this solver promise before registering its own
        // promiseMap entry, so hold the viewer's idle gate across that gap.
        if (pendingPathRequests === 0) releasePendingPathRequests = viewer.promise();
        pendingPathRequests++;
        void pending.then(releasePathRequest, releasePathRequest);
        return pending;
      };
      if (shot) {
        shotExtentsRef.current = null;
        try {
          shotExtentsRef.current = readMdxExtents(await readAsset(modelAsset));
        } catch {
          shotExtentsRef.current = null;
        }
      }

      // Load the model (assumed to be in MDX|MDL format)
      const model = await viewer.load(modelAsset, pathSolver);
      if (cancelled || loadRequestIdRef.current !== requestId) return;
      if (!(model instanceof MdxModel)) {
        if (shot) document.documentElement.dataset.viewerError = 'not an mdx model';
        localFiles?.onError('Could not parse this MDX or MDL model.');
        return;
      }
      modelInstance = model.addInstance();
      if (shot) freezeShotPose(modelInstance);
      modelRef.current = model;
      try {
        const cams = model.cameras;
        setCameras(cams);
      } catch {
        setCameras([]);
      }

      if (cancelled || loadRequestIdRef.current !== requestId) return;
      instanceRef.current = modelInstance;

      const anim = animationSessionRef.current;
      const preserveAnim = Boolean(
        cameraSessionKey && anim.sessionKey === cameraSessionKey,
      );
      let nextSeq = 0;
      if (shot) {
        const want = (shotSequence ?? 'Stand').trim().toLowerCase();
        const exact = model.sequences.findIndex((seq) => seq.name.toLowerCase() === want);
        const prefix = model.sequences.findIndex((seq) => seq.name.toLowerCase().startsWith(want));
        nextSeq = exact >= 0 ? exact : prefix >= 0 ? prefix : 0;
      } else if (preserveAnim) {
        if (anim.sequenceName) {
          const byName = model.sequences.findIndex((seq) => seq.name === anim.sequenceName);
          if (byName >= 0) nextSeq = byName;
        } else if (anim.sequenceIndex < model.sequences.length) {
          nextSeq = anim.sequenceIndex;
        }
      } else {
        anim.sessionKey = cameraSessionKey ?? modelPath ?? '';
        anim.sequenceIndex = 0;
        anim.sequenceName = model.sequences[0]?.name ?? '';
      }

      setSequences(model.sequences);
      setCurrentSeq(nextSeq);

      // Add scene and basic camera, grid setup
      scene.addInstance(modelInstance);

      // Build collision shape instances (hidden by default)
      collisionInstancesRef.current = [];
      const boxModel = boxModelRef.current;
      const sphereModel = sphereModelRef.current;
      try {
        const shapes = model.collisionShapes || [];
        for (const shape of shapes) {
          // Shape types: 0=Box, 1=Cylinder, 2=Sphere (per mdx-m3-viewer)
          if (shape.type === 0 && boxModel) {
            const inst = boxModel.addInstance();
            const [min, max] = shape.vertices;
            const x = (max[0] + min[0]) / 2;
            const y = (max[1] + min[1]) / 2;
            const z = (max[2] + min[2]) / 2;
            const w = (max[0] - min[0]) / 2;
            const d = (max[1] - min[1]) / 2;
            const h = (max[2] - min[2]) / 2;
            inst.setLocation([x, y, z]);
            inst.setScale([w, d, h]);
            inst.dontInheritScaling = false;
            inst.setParent(modelInstance.nodes[shape.index]);
            inst.setScene(scene);
            inst[collisionsVisible ? 'show' : 'hide']();
            collisionInstancesRef.current.push(inst);
          } else if (shape.type === 2 && sphereModel) {
            const inst = sphereModel.addInstance();
            inst.setLocation([0, 0, 0]);
            inst.uniformScale(shape.boundsRadius);
            inst.dontInheritScaling = false;
            inst.setParent(modelInstance.nodes[shape.index]);
            inst.setScene(scene);
            inst[collisionsVisible ? 'show' : 'hide']();
            collisionInstancesRef.current.push(inst);
          } else {
            console.log('COLLISION SHAPE NOT SUPPOTED', shape);
          }
        }
      } catch {
        // ignore
      }

      // Utility to update camera position from spherical coords
      let isDragging = false;
      let lastX = 0;
      let lastY = 0;
      let lastDistance = 0;
      const orbit = orbitCameraRef.current;
      const preserveOrbit = Boolean(
        cameraSessionKey && orbit.sessionKey === cameraSessionKey,
      );
      if (!preserveOrbit) {
        orbit.sessionKey = cameraSessionKey ?? modelPath ?? '';
        orbit.horizontalAngle = 0;
        orbit.verticalAngle = Math.PI / 6;
        orbit.distance = Math.max(200, Math.min(1000, modelInstance.getBounds().r * 5));
        vec3.set(orbit.target, modelInstance.getBounds().x, modelInstance.getBounds().y, 0);
      }

      const modelCam = modelCameraSessionRef.current;
      const preserveModelCam = Boolean(
        cameraSessionKey && modelCam.sessionKey === cameraSessionKey,
      );
      let restoredCameraIndex: number | null = null;
      if (preserveModelCam && modelCam.cameraIndex != null) {
        if (modelCam.cameraIndex < model.cameras.length) {
          restoredCameraIndex = modelCam.cameraIndex;
        } else if (modelCam.cameraName) {
          const byName = model.cameras.findIndex((c) => c.name === modelCam.cameraName);
          if (byName >= 0) restoredCameraIndex = byName;
        }
      } else if (!preserveModelCam) {
        modelCam.sessionKey = cameraSessionKey ?? modelPath ?? '';
        modelCam.cameraIndex = null;
        modelCam.cameraName = '';
      }

      const updateCamera = () => {
        const x = orbit.distance * Math.cos(orbit.verticalAngle) * Math.cos(orbit.horizontalAngle);
        const y = orbit.distance * Math.cos(orbit.verticalAngle) * Math.sin(orbit.horizontalAngle);
        const z = orbit.distance * Math.sin(orbit.verticalAngle);
        const camPos = vec3.fromValues(orbit.target[0] + x, orbit.target[1] + y, orbit.target[2] + z);
        camera.moveToAndFace(camPos, orbit.target, [0, 0, 1]);
        syncOrbitCameraSelection();
      };
      if (restoredCameraIndex != null && !applyModelCameraIndex(restoredCameraIndex)) {
        updateCamera();
      } else if (restoredCameraIndex == null) {
        updateCamera();
      }

      // Mouse & wheel controls
      let isTouch = false;
      let leftDown = false;
      let middleDown = false;
      let rightDown = false;

      onMouseDown = (e: MouseEvent) => {
        e.preventDefault();
        if (e.button === 0) {
          leftDown = true;
        }
        if (e.button === 1) middleDown = true;
        if (e.button === 2) rightDown = true;
        isDragging = leftDown || middleDown || rightDown;
        lastX = e.clientX;
        lastY = e.clientY;
      };

      onTouchStart = (e: TouchEvent) => {
        e.preventDefault();
        if (e.touches.length === 1) {
          isTouch = true;
          isDragging = true;
          lastX = e.touches[0].clientX;
          lastY = e.touches[0].clientY;
        } else if (e.touches.length === 2) {
          isTouch = true;
          isDragging = true;
          // Calculate initial distance between two fingers
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          lastDistance = Math.sqrt(dx * dx + dy * dy);
        }
      };

      onMouseMove = (e: MouseEvent) => {
        if (!isDragging || isTouch) return;
        if (middleDown || (leftDown && rightDown)) { // pan with middle or L+R
          const dx = e.clientX - lastX;
          const dy = e.clientY - lastY;
          lastX = e.clientX;
          lastY = e.clientY;
          if (!canvas) return;
          const w = canvas.width;
          const h2 = canvas.height;
          const sw = -dx / w * orbit.distance;
          const sh = dy / h2 * orbit.distance;
          // Move target along camera right (directionX) and up (directionY)
          vec3.add(
            orbit.target,
            orbit.target,
            vec3.scale(
              vecHeap,
              vec3.normalize(vecHeap, vec3.set(vecHeap, camera.directionX[0], camera.directionX[1], camera.directionX[2])),
              sw,
            ),
          );
          vec3.add(
            orbit.target,
            orbit.target,
            vec3.scale(
              vecHeap,
              vec3.normalize(vecHeap, vec3.set(vecHeap, camera.directionY[0], camera.directionY[1], camera.directionY[2])),
              sh,
            ),
          );
        } else if (leftDown) { // left click to rotate
          const dx = e.clientX - lastX;
          const dy = e.clientY - lastY;
          lastX = e.clientX;
          lastY = e.clientY;
          const ROT_SPEED = Math.PI / 360; // radians per pixel
          orbit.horizontalAngle -= dx * ROT_SPEED;
          orbit.verticalAngle += dy * ROT_SPEED;
          orbit.verticalAngle = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, orbit.verticalAngle));
        } else if (rightDown) { // right click to move target along ground plane
          const dx = e.clientX - lastX;
          const dy = e.clientY - lastY;
          lastX = e.clientX;
          lastY = e.clientY;

          const dirX = camera.directionX;
          const dirY = camera.directionY;
          if (!canvas) return;
          const w = canvas.width;
          const h2 = canvas.height;
          const sw = -dx / w * orbit.distance;
          const sh = dy / h2 * orbit.distance;
          vec3.add(
            orbit.target,
            orbit.target,
            vec3.scale(vecHeap, vec3.normalize(vecHeap, vec3.set(vecHeap, dirX[0], dirX[1], 0)), sw),
          );
          vec3.add(
            orbit.target,
            orbit.target,
            vec3.scale(vecHeap, vec3.normalize(vecHeap, vec3.set(vecHeap, dirY[0], dirY[1], 0)), sh),
          );
        }
        updateCamera();
      };

      onMouseUp = (e: MouseEvent) => {
        if (e.button === 0) leftDown = false;
        if (e.button === 1) middleDown = false;
        if (e.button === 2) rightDown = false;
        isDragging = leftDown || middleDown || rightDown;
      };

      onTouchMove = (e: TouchEvent) => {
        if (!isDragging || !isTouch) return;
        e.preventDefault();
        if (e.touches.length === 1) {
          const dx = e.touches[0].clientX - lastX;
          const dy = e.touches[0].clientY - lastY;
          lastX = e.touches[0].clientX;
          lastY = e.touches[0].clientY;
          const ROT_SPEED = Math.PI / 360; // radians per pixel
          orbit.horizontalAngle -= dx * ROT_SPEED;
          orbit.verticalAngle += dy * ROT_SPEED;
          orbit.verticalAngle = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, orbit.verticalAngle));
          updateCamera();
        } else if (e.touches.length === 2) {
          // Pinch to zoom
          const dx = e.touches[0].clientX - e.touches[1].clientX;
          const dy = e.touches[0].clientY - e.touches[1].clientY;
          const currentDistance = Math.sqrt(dx * dx + dy * dy);

          if (lastDistance > 0) {
            const scale = currentDistance / lastDistance;
            const ZOOM_SPEED = -1;
            orbit.distance *= 1 + (scale - 1) * ZOOM_SPEED;
            orbit.distance = Math.max(1, Math.min(MAX_DISTANCE, orbit.distance));
            updateCamera();
          }

          lastDistance = currentDistance;
        }
      };

      onTouchEnd = (e: TouchEvent) => {
        e.preventDefault();
        isDragging = false;
        isTouch = false;
        lastDistance = 0; // Reset distance for next gesture
      };

      // endDrag replaced by onMouseUp per-button tracking

      onWheel = (e: WheelEvent) => {
        e.preventDefault();
        const delta = e.deltaY;
        const ZOOM_SPEED = 0.1;
        // adjust distance exponentially for smooth zoom
        orbit.distance *= 1 + (delta > 0 ? ZOOM_SPEED : -ZOOM_SPEED);
        orbit.distance = Math.max(1, Math.min(MAX_DISTANCE, orbit.distance));
        updateCamera();
      };

      if (canvas) {
        canvas.addEventListener('mousedown', onMouseDown);
        canvas.addEventListener('wheel', onWheel!, { passive: false });
        canvas.addEventListener('touchstart', onTouchStart, { passive: false });
        canvas.addEventListener('touchmove', onTouchMove, { passive: false });
        canvas.addEventListener('touchend', onTouchEnd, { passive: false });
      }
      window.addEventListener('mousemove', onMouseMove!);
      window.addEventListener('mouseup', onMouseUp!);
    })().catch((err: unknown) => {
      if (cancelled) return;
      const message = err instanceof Error ? err.message : 'load failed';
      if (shot) document.documentElement.dataset.viewerError = message;
      localFiles?.onError(message);
    });

    return () => {
      cancelled = true;
      // Hide/detach cut box overlay instance on model unload
      try {
        cutBoxOverlayRef.current?.hide?.();
      } catch {
        // ignore
      }
      cutBoxOverlayRef.current = null;
      if (canvas && onMouseDown && onWheel && onMouseMove && onMouseUp && onTouchStart && onTouchMove && onTouchEnd) {
        canvas.removeEventListener('mousedown', onMouseDown);
        canvas.removeEventListener('wheel', onWheel);
        canvas.removeEventListener('touchstart', onTouchStart);
        canvas.removeEventListener('touchmove', onTouchMove);
        canvas.removeEventListener('touchend', onTouchEnd);
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp!);
      }
      viewer.resources.forEach((resource) => viewer.unload(resource));

      collisionInstancesRef.current = [];
      if (instanceRef.current === modelInstance) {
        instanceRef.current = null;
      }
      if (modelRef.current === (modelInstance?.model as (MdxModel | undefined))) {
        modelRef.current = null;
        setCameras([]);
        setCurrentCamera(null);
      }
    };
  }, [modelPath, modelRevision, cameraSessionKey, canvasRef.current, viewer, shot, shotSequence, localFiles]);

  const [progress, setProgress] = useState(0);

  useEffect(() => {
    if (sequences.length) onSequenceChange?.(currentSeq);
  }, [currentSeq, sequences, onSequenceChange]);

  // Apply sequence when currentSeq updates.
  // setSequence rewinds frame to the interval start. A shot pose is settled once per instance.
  useEffect(() => {
    const inst = instanceRef.current;
    const pose = shotPoseRef.current;
    const settled = Boolean(shot && inst && pose?.inst === inst && pose.seq === currentSeq);
    const bindShotView = (): void => {
      window.__shotWarmup = (seconds: number): void => {
        const liveScene = sceneRef.current;
        const liveInst = instanceRef.current;
        if (!liveScene || !liveInst || !Number.isFinite(seconds) || seconds < 0 || seconds > 120) throw new Error('Invalid particle capture time');
        settleShotPose(liveScene, liveInst, 0, seconds);
        viewer?.updateAndRender(0);
      };
      window.__shotView = (name: string, reference?: ShotCameraReference) => {
        const liveScene = sceneRef.current;
        const liveInst = instanceRef.current;
        if (!liveScene || !liveInst) return '';
        applyShotView(liveScene, liveInst, name, shotExtentsRef.current, reference);
        viewer?.updateAndRender(0);
        document.documentElement.dataset.viewerView = name;
        return name;
      };
    };
    if (inst && !settled) {
      inst.setSequence(currentSeq);
      // 0 = loop based on model, 1 = never loop, 2 = always loop (see mdx impl)
      inst.sequenceLoopMode = 0;
      const seq = sequences[currentSeq];
      if (shot && seq) {
        inst.timeScale = 0;
        const scene = sceneRef.current;
        if (scene) applyShotView(scene, inst, 'front', shotExtentsRef.current);
        bindShotView();
      }
      setProgress(0);
    } else if (shot && inst) {
      inst.timeScale = 0;
      bindShotView();
    }
    if (cameraSessionKey) {
      const anim = animationSessionRef.current;
      anim.sessionKey = cameraSessionKey;
      anim.sequenceIndex = currentSeq;
      anim.sequenceName = sequences[currentSeq]?.name ?? anim.sequenceName;
    }
    if (!shot || !inst || !viewer || settled) return undefined;
    let cancelled = false;
    delete document.documentElement.dataset.viewerReady;
    void (async () => {
      // A queued idle event can arrive after another dependency starts loading.
      do { await viewer.whenAllLoaded(); } while (viewer.promiseMap.size > 0);
      if (cancelled) return;
      const scene = sceneRef.current;
      const live = instanceRef.current;
      const liveSeq = sequences[currentSeq];
      if (scene && live && liveSeq) {
        const span = liveSeq.interval[1] - liveSeq.interval[0];
        settleShotPose(scene, live, liveSeq.interval[0] + span / 2);
      }
      resizeViewerToCanvas();
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      if (cancelled || live == null || instanceRef.current !== live) return;
      viewer.updateAndRender(0);
      shotPoseRef.current = { inst: live, seq: currentSeq };
      document.documentElement.dataset.viewerSequence = sequences[currentSeq]?.name ?? '';
      document.documentElement.dataset.viewerReady = '1';
    })();
    return () => {
      cancelled = true;
      const published = shotPoseRef.current?.inst === inst && shotPoseRef.current.seq === currentSeq;
      if (!published) delete document.documentElement.dataset.viewerReady;
    };
  }, [currentSeq, cameraSessionKey, sequences, shot, viewer]);

  // Keep a live progress percentage for the active sequence
  useEffect(() => {
    if (!renderActive) return undefined;
    let raf = 0;
    const tick = () => {
      const inst = instanceRef.current;
      const seq = sequences[currentSeq];
      if (inst && seq) {
        const start = seq.interval[0];
        const end = seq.interval[1];
        const length = Math.max(1, end - start);
        const local = Math.max(0, inst.frame - start);
        const modelLoops = seq.nonLooping === 0;
        const effectiveLoops = inst.sequenceLoopMode === 2 ? true : inst.sequenceLoopMode === 1 ? false : modelLoops;
        if (effectiveLoops) {
          setProgress((local % length) / length);
        } else {
          setProgress(Math.min(1, local / length));
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [sequences, currentSeq, renderActive]);

  const [isFullscreen, setIsFullscreen] = useState(alwaysFullscreen ?? false);
  const scrollPositionRef = useRef<{ x: number; y: number } | null>(null);
  const [copied, setCopied] = useState(false);

  const [cutBoxEnabled, setCutBoxEnabled] = useState<boolean>(false);
  const [cutBox, setCutBox] = useState<CutBox>(() => ({
    minX: -50,
    minY: -50,
    minZ: -50,
    maxX: 50,
    maxY: 50,
    maxZ: 50,
  }));
  const [cutBoxCopied, setCutBoxCopied] = useState(false);

  const handleFullscreenToggle = () => {
    if (!isFullscreen) {
      // Entering fullscreen - save current scroll position
      scrollPositionRef.current = { x: window.scrollX, y: window.scrollY };
    }
    setIsFullscreen(!isFullscreen);
  };

  const handleCopyLink = async () => {
    const viewerUrl = `${window.location.origin}/viewer?${source === 'browse' ? 'source=browse&' : ''}model=${encodeURIComponent(modelPath || '')}`;
    try {
      if (localFiles) await localFiles.copyText(localFiles.link);
      else await navigator.clipboard.writeText(viewerUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy link:', err);
    }
  };

  const handleSelectCamera = (idx: number) => {
    applyModelCameraIndex(idx);
  };

  const handleDownloadAssets = async () => {
    try {
      const files = Array.from(loadedFilesRef.current.keys());
      if (files.length === 0) return;
      const source = baseUrlRef.current.includes('/api/browse-assets') ? 'browse' : 'export';
      await downloadAssetsZip({ files, source });
    } catch (e) {
      console.error('Failed to download assets', e);
    }
  };

  const handleToggleCollisions = () => {
    const next = !collisionsVisible;
    setCollisionsVisible(next);
    for (const inst of collisionInstancesRef.current) {
      if (next) inst.show?.();
      else inst.hide?.();
    }
  };

  const handleToggleGrid = () => {
    const next = !gridVisible;
    setGridVisible(next);
    for (const inst of gridInstancesRef.current) {
      try {
        if (next) inst.show?.();
        else inst.hide?.();
      } catch { /* noop */ }
    }
  };

  const resetCutBoxToModelBounds = () => {
    const inst = instanceRef.current;
    if (!inst) return;
    setCutBox(cutBoxFromInstanceBounds(inst));
  };

  // Keep the cut box overlay instance in sync (create lazily when enabled).
  useEffect(() => {
    const scene = sceneRef.current;
    const boxModel = cutBoxModelRef.current ?? boxModelRef.current;
    if (!scene || !boxModel) return;

    if (!cutBoxEnabled) {
      try {
        cutBoxOverlayRef.current?.hide?.();
      } catch {
        // ignore
      }
      return;
    }

    let overlay = cutBoxOverlayRef.current;
    if (!overlay) {
      try {
        overlay = boxModel.addInstance();
        overlay.setScene(scene);
        overlay.dontInheritScaling = false;
        cutBoxOverlayRef.current = overlay;
      } catch {
        cutBoxOverlayRef.current = null;
        return;
      }
    }

    try {
      const cx = (cutBox.minX + cutBox.maxX) / 2;
      const cy = (cutBox.minY + cutBox.maxY) / 2;
      const cz = (cutBox.minZ + cutBox.maxZ) / 2;
      const sx = (cutBox.maxX - cutBox.minX) / 2;
      const sy = (cutBox.maxY - cutBox.minY) / 2;
      const sz = (cutBox.maxZ - cutBox.minZ) / 2;
      overlay.setLocation([cx, cy, cz]);
      overlay.setScale([Math.max(0.001, sx), Math.max(0.001, sy), Math.max(0.001, sz)]);
      overlay.show?.();
    } catch {
      // ignore
    }
  }, [cutBoxEnabled, cutBox]);

  // When enabling cut box, default to model bounds (if available).
  useEffect(() => {
    if (!cutBoxEnabled) return;
    const inst = instanceRef.current;
    if (!inst) return;
    setCutBox((prev) => {
      // If the box looks like the default placeholder, snap to model bounds.
      const looksDefault = Math.abs(prev.minX + 50) < 1e-6
        && Math.abs(prev.maxX - 50) < 1e-6
        && Math.abs(prev.minY + 50) < 1e-6
        && Math.abs(prev.maxY - 50) < 1e-6
        && Math.abs(prev.minZ + 50) < 1e-6
        && Math.abs(prev.maxZ - 50) < 1e-6;
      return looksDefault ? cutBoxFromInstanceBounds(inst) : prev;
    });
  }, [cutBoxEnabled]);

  const cutBoxCode = useMemo(() => {
    const min = `[${formatNumberForCode(cutBox.minX)}, ${formatNumberForCode(cutBox.minY)}, ${formatNumberForCode(cutBox.minZ)}]`;
    const max = `[${formatNumberForCode(cutBox.maxX)}, ${formatNumberForCode(cutBox.maxY)}, ${formatNumberForCode(cutBox.maxZ)}]`;
    return `model.modify.deleteVerticesInsideBox(${min}, ${max});`;
  }, [cutBox]);

  const modelBounds = useMemo<CutBox | undefined>(() => {
    const inst = instanceRef.current;
    if (!inst) return undefined;
    return cutBoxFromInstanceBounds(inst);
  }, [cutBoxEnabled, modelPath]);

  const handleCopyCutBoxCode = async () => {
    try {
      if (localFiles) await localFiles.copyText(cutBoxCode);
      else await navigator.clipboard.writeText(cutBoxCode);
      setCutBoxCopied(true);
      setTimeout(() => setCutBoxCopied(false), 2000);
    } catch (err) {
      console.error('Failed to copy cut box code:', err);
    }
  };

  useEffect(() => {
    // If exiting fullscreen, immediately resize canvas and restore scroll
    if (!isFullscreen && scrollPositionRef.current) {
      resizeViewerToCanvas();
      // Restore scroll position
      window.scrollTo(scrollPositionRef.current.x, scrollPositionRef.current.y);
      // This is a hack to fix a bug where the canvas is not resized when exiting fullscreen
      setTimeout(() => {
        resizeViewerToCanvas();
      }, 100);
    }

    resizeViewerToCanvas();
  }, [isFullscreen]);

  // Handle escape key to exit fullscreen
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isFullscreen && !alwaysFullscreen) {
        handleFullscreenToggle();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isFullscreen, alwaysFullscreen]);

  const handleSelectSequence = (idx: number) => {
    const inst = instanceRef.current;
    if (inst && idx === currentSeq) {
      try {
        inst.sequenceEnded = false;
        inst.frame = 0;
        inst.counter = 0;
        inst.setSequence(idx);
        inst.sequenceLoopMode = 0;
        setProgress(0);
      } catch {
        // ignore
      }
    } else {
      setCurrentSeq(idx);
    }
  };

  useEffect(() => {
    if (!playbackSelection) return;
    // Resolve against the loaded artifact, whose indices change after filtering.
    const requested = playbackSelection.index;
    const index = requested !== undefined && sequences[requested]?.name === playbackSelection.name ? requested : sequences.findIndex((sequence) => sequence.name === playbackSelection.name);
    if (index >= 0) handleSelectSequence(index);
  }, [playbackSelection, sequences]);

  return (
    <div className={`flex flex-col lg:flex-row w-full h-full ${alwaysFullscreen ? 'fixed inset-0 z-50' : isFullscreen ? 'fixed inset-0 z-50' : ''}`}>
      <div ref={canvasContainerRef} className={`relative flex-1 min-h-0 ${alwaysFullscreen || isFullscreen ? 'h-full' : 'h-full'}`}>
        {!shot && loadedBytes > 0 && (
          <div className="absolute top-2 right-2 z-10 pointer-events-none text-white text-sm drop-shadow-[0_1px_2px_rgba(0,0,0,0.85)]">
            {formatLoadedSize(loadedBytes)}
          </div>
        )}
        {!shot && <div className="absolute top-2 left-2 z-10 flex gap-2">
          {!alwaysFullscreen && (
            <Button
              variant="secondary"
              size="sm"
              onClick={handleFullscreenToggle}
              className="w-10 h-10 text-2xl bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))] focus:outline-none"
            >
              <TooltipHelp
                trigger={<span>{isFullscreen ? '✕' : '⛶'}</span>}
                tooltips={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'} asChild
              />
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            onClick={handleToggleCollisions}
            className="w-10 h-10 text-2xl bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))] focus:outline-none"
          >
            <TooltipHelp
              trigger={<span>{collisionsVisible ? '•' : '◱'}</span>}
              tooltips={collisionsVisible ? 'Hide collision shapes' : 'Show collision shapes'} asChild
            />
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={handleToggleGrid}
            className="w-10 h-10 text-2xl bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))] focus:outline-none"
          >
            <TooltipHelp
              trigger={<span>{gridVisible ? '⌗' : '⎕'}</span>}
              tooltips={gridVisible ? 'Hide grid' : 'Show grid'} asChild
            />
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleCopyLink()}
            className={'w-10 h-10 text-2xl bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))] focus:outline-none'}
          >
            <TooltipHelp
              trigger={<span>{copied ? '✔' : '🔗'}</span>}
              tooltips={copied ? 'Copy viewer link' : 'Copy viewer link'} asChild
            />
          </Button>
          {serverConfig.isSharedHosting && <Button
            variant="secondary"
            size="sm"
            onClick={() => void handleDownloadAssets()}
            disabled={loadedCount === 0}
            className="w-10 h-10 text-xl bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))] focus:outline-none p-0"
          >
            <TooltipHelp
              trigger={<Download className="h-full w-full" />}
              tooltips={loadedCount === 0 ? 'No model loaded' : 'Download model'} asChild
            />
          </Button>}
          {(serverConfig.isDev || localFiles) && <Button
            variant="secondary"
            size="sm"
            onClick={() => setCutBoxEnabled((v) => !v)}
            className="w-10 h-10 text-2xl bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))] focus:outline-none"
          >
            <TooltipHelp
              trigger={<span>{cutBoxEnabled ? '▭' : '▢'}</span>}
              tooltips={cutBoxEnabled ? 'Disable Cut Box' : 'Enable Cut Box'} asChild
            />
          </Button>}
          {wowModelPath && !serverConfig.isSharedHosting && <Button
            variant="secondary" size="sm" asChild aria-label="Open WoW renderer in a new tab"
            title="Open WoW renderer in a new tab"
            className="w-10 h-10 bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))]"
          ><a href={`/wow-viewer?model=${encodeURIComponent(wowModelPath)}${wowSkinId ? `&skin=${encodeURIComponent(wowSkinId)}` : ''}`} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-5 w-5" /></a></Button>}
        </div>}
        {!shot && <div className="absolute bottom-2 left-2 z-10 flex items-end gap-3">
          <TooltipHelp
            trigger={<span className="inline-flex"><Mouse className="w-6 h-6 text-[hsl(var(--viewer-sidebar-fg))]/90 drop-shadow" /></span>}
            tooltips={(
              <div className="text-sm leading-5">
                <div><span className="font-semibold">Left click</span>: orientation (rotate)</div>
                <div><span className="font-semibold">Right click</span>: forward/backward/left/right</div>
                <div><span className="font-semibold">Middle click</span>: up/down/left/right</div>
              </div>
            )}
            asChild
          />
        </div>}
        <canvas
          ref={canvasRef}
          width={1}
          height={1}
          className="w-full h-full min-h-0 bg-secondary shadow-inner"
          onClick={(e) => {
            if (e.detail === 2) { // double click to enter fullscreen
              handleFullscreenToggle();
            }
          }}
        />
        {canvasOverlay}
      </div>
      {!shot && <div className={`flex lg:flex-row flex-col lg:h-full lg:max-h-none min-h-0 ${animationList || cutBoxEnabled ? 'h-[420px] max-h-[65%]' : 'max-h-[50%]'} lg:border-l border-t lg:border-t-0 border-[hsl(var(--viewer-divider))] flex-shrink-0 relative z-10 bg-[hsl(var(--viewer-sidebar-bg))] text-[hsl(var(--viewer-sidebar-fg))]`}>
        <div className={`${animationList ? 'h-full lg:w-80' : 'lg:w-60'} ${cutBoxEnabled ? 'max-h-[45%] lg:max-h-none' : ''} w-full lg:h-full min-h-0 lg:border-r border-b lg:border-b-0 border-[hsl(var(--viewer-divider))] flex flex-col`}>
          <div className={`flex-1 min-h-0 lg:flex lg:flex-col lg:overflow-hidden viewer-scroll ${animationList ? 'flex flex-col overflow-hidden' : 'overflow-y-auto'}`}>
            {!animationList && <>
            <div className="px-3 py-2 font-semibold bg-[hsl(var(--viewer-item-active))] text-[hsl(var(--viewer-sidebar-fg))] border-b border-[hsl(var(--viewer-divider))] lg:sticky lg:top-0 lg:z-10">
              Cameras ({cameras.length})
            </div>
            <div className={`${animationList ? 'max-h-48 overflow-y-auto shrink-0' : 'lg:max-h-48 lg:overflow-y-auto'} lg:border-b border-b border-[hsl(var(--viewer-divider))]`}>
              <ul className="divide-y divide-[hsl(var(--viewer-divider))]">
                {cameras.length === 0 ? (
                  <div className="p-3 text-muted-foreground">No cameras</div>
                ) : (
                  cameras.map((cam, idx) => (
                  <li
                    key={idx}
                    onClick={() => handleSelectCamera(idx)}
                    className={`px-3 py-2 cursor-pointer ${idx === currentCamera ? 'bg-[hsl(var(--viewer-item-active))]' : 'hover:bg-[hsl(var(--viewer-item-hover))]'}`}
                  >
                    {cam.name || `Camera ${idx}`}
                    <span className="text-[hsl(var(--viewer-muted))] text-xs flex items-center gap-1">
                      FOV: {(((cam?.fieldOfView ?? 0) * 180) / Math.PI).toFixed(1)}°
                    </span>
                  </li>
                  ))
                )}
              </ul>
            </div>
            <div className="h-6" />
            </>}
            <div className={`pl-3 pr-2 py-2 font-semibold bg-[hsl(var(--viewer-item-active))] text-[hsl(var(--viewer-sidebar-fg))] border-b border-[hsl(var(--viewer-divider))] lg:sticky ${animationList ? 'lg:top-0' : 'lg:top-[60px]'} lg:z-10 flex items-center justify-between gap-2 shrink-0`}>
              Animations{!animationList && ` (${sequences.length})`}
              {animationHeaderAction}
            </div>
            <div className={`lg:flex-1 lg:min-h-0 lg:overflow-y-auto flex flex-col ${animationList ? 'flex-1 min-h-0 overflow-hidden' : ''}`}>
              {animationList ?? (
              <ul className="divide-y divide-[hsl(var(--viewer-divider))]">
                {sequences.length === 0 ? (
                  <div className="p-3 text-muted-foreground">Loading animations...</div>
                ) : (
                  sequences.map((seq, idx) => (
                  <li
                    key={idx}
                    onClick={() => handleSelectSequence(idx)}
                    className={`px-3 py-2 cursor-pointer relative ${idx === currentSeq ? 'bg-[hsl(var(--viewer-item-active))]' : 'hover:bg-[hsl(var(--viewer-item-hover))]'}`}
                  >
                    {seq.name || `Sequence ${idx}`}
                    <span className="text-[hsl(var(--viewer-muted))] text-xs flex items-center gap-1">
                      ({idx})
                      Duration: {((seq.interval[1] - seq.interval[0]) / 1000).toFixed(3)} s
                      {!seq.nonLooping ? ', looping' : ''}
                    </span>
                    {idx === currentSeq ? (
                      <div className="absolute left-0 bottom-0 h-[2px] bg-[hsl(var(--animation-progress))]" style={{ width: `${Math.round(progress * 100)}%` }} />
                    ) : null}
                  </li>
                  ))
                )}
              </ul>
              )}
            </div>
          </div>
        </div>

        {cutBoxEnabled ? (
        <div className="lg:w-[540px] w-full lg:h-full flex flex-col flex-1 lg:flex-none min-h-0">
          <div className="px-3 py-2 font-semibold bg-[hsl(var(--viewer-item-active))] border-b border-[hsl(var(--viewer-divider))] lg:sticky lg:top-0 lg:z-10 flex items-center justify-between">
            <div className="flex items-center gap-2">
              Cut Box
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={resetCutBoxToModelBounds}
                disabled={!instanceRef.current}
                className="h-8 px-2 bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))]"
              >
                Reset
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void handleCopyCutBoxCode()}
                className="h-8 px-2 bg-[hsl(var(--viewer-control-bg))] text-[hsl(var(--viewer-sidebar-fg))] border border-[hsl(var(--viewer-divider))] hover:bg-[hsl(var(--viewer-item-hover))]"
              >
                {cutBoxCopied ? 'Copied' : 'Copy code'}
              </Button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-hidden">
            <div className="p-3 h-full flex flex-col min-h-0 gap-3">
              <div className="text-xs text-[hsl(var(--viewer-muted))] leading-5 flex-shrink-0">
                Drag rectangle sides in the ortho views to edit min/max. Use mouse wheel to zoom (won’t scroll this panel).
              </div>

              <div className="flex-1 min-h-0 flex flex-col gap-3">
                <div className="flex-1 min-h-0">
                  <CutBoxOrthoView
                    title="Top (X / Y)"
                    enabled={cutBoxEnabled}
                    box={cutBox}
                    modelBounds={modelBounds}
                    plane="xy"
                    onChangeBox={setCutBox}
                  />
                </div>

                <div className="flex-1 min-h-0">
                  <CutBoxOrthoView
                    title="Side (X / Z)"
                    enabled={cutBoxEnabled}
                    box={cutBox}
                    modelBounds={modelBounds}
                    plane="xz"
                    onChangeBox={setCutBox}
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-[hsl(var(--viewer-divider))] flex-shrink-0">
                <div className="text-xs font-mono text-[hsl(var(--viewer-muted))] break-words">
                  {cutBoxCode}
                </div>
              </div>
            </div>
          </div>
        </div>
        ) : null}
      </div>}
    </div>
  );
}

function shotExtentBox(extents: ShotExtents, inst: MdxModelInstance): ExtentBox | null {
  const seq = inst.sequence >= 0 ? extents.sequences[inst.sequence] : undefined;
  if (seq && usefulExtent(seq)) return seq;
  if (usefulExtent(extents.model)) return extents.model;
  return null;
}

/** Model faces +X. `left` looks from the model's left toward its right. */
function applyShotView(scene: Scene, inst: MdxModelInstance, view: string, extents: ShotExtents | null, reference?: ShotCameraReference): void {
  const offset = shotViewOffset(view);
  const topDown = view === 'top' || view === 'bottom';
  if (reference) {
    frameReferenceCamera(scene.camera, reference);
    return;
  }
  const box = extents ? shotExtentBox(extents, inst) : null;
  if (box) {
    frameShotCamera(scene.camera, box, offset, topDown ? undefined : extents?.points);
    return;
  }
  const bounds = inst.getBounds();
  const target = vec3.fromValues(bounds.x, bounds.y, bounds.z);
  const fov = scene.camera.fov > 0 ? scene.camera.fov : Math.PI / 4;
  const distance = Math.max(bounds.r * 2.2, (bounds.r / Math.sin(fov / 2)) * 1.35);
  scene.camera.moveToAndFace(
    vec3.fromValues(target[0] + distance * offset[0], target[1] + distance * offset[1], target[2] + distance * offset[2]),
    target,
    vec3.fromValues(offset[3], offset[4], offset[5]),
  );
}

function shotViewOffset(view: string): readonly [number, number, number, number, number, number] {
  switch (view) {
    case 'back': return [-1, 0, 0, 0, 0, 1];
    case 'left': return [0, 1, 0, 0, 0, 1];
    case 'right': return [0, -1, 0, 0, 0, 1];
    case 'top': return [0, 0, 1, 1, 0, 0];
    case 'bottom': return [0, 0, -1, 1, 0, 0];
    default: return [1, 0, 0, 0, 0, 1];
  }
}

async function createGridModel(viewer: ModelViewer, scene: Scene, size: number, step: number): Promise<MdxModelInstance[]> {
  const thickness1 = 0.2;
  const lineWidth = mdlx.primitives.createCube(size * step, thickness1, thickness1);
  const lineHeight = mdlx.primitives.createCube(thickness1, size * step, thickness1);
  const thickness2 = 1;
  const lineWidth2 = mdlx.primitives.createCube(size * step, thickness2, thickness2);
  const lineHeight2 = mdlx.primitives.createCube(thickness2, size * step, thickness2);

  const colorDefault = [0.5, 0.5, 0.5];
  const colorRed = [1, 0, 0];
  const colorGreen = [0, 1, 0];

  const whiteLineWidthMdx = (await mdlx.createPrimitive(viewer, lineWidth, { color: new Float32Array(colorDefault) }))!;
  const whiteLineHeightMdx = (await mdlx.createPrimitive(viewer, lineHeight, { color: new Float32Array(colorDefault) }))!;
  const instances: MdxModelInstance[] = [];
  // White lines at the grid steps
  for (let i = -size * step; i <= size * step; i += step) {
    const widthLine = whiteLineWidthMdx.addInstance();
    const heightLine = whiteLineHeightMdx.addInstance();
    scene.addInstance(widthLine);
    scene.addInstance(heightLine);
    widthLine.setLocation([0, i, 0]);
    heightLine.setLocation([i, 0, 0]);
    instances.push(widthLine, heightLine);
  }

  // Red and green lines at the origin
  const redLineMdx = (await mdlx.createPrimitive(viewer, lineWidth2, { color: new Float32Array(colorRed) }))!;
  const redLine = redLineMdx.addInstance();
  scene.addInstance(redLine);
  instances.push(redLine);

  const greenLineMdx = (await mdlx.createPrimitive(viewer, lineHeight2, { color: new Float32Array(colorGreen) }))!;
  const greenLine = greenLineMdx.addInstance();
  scene.addInstance(greenLine);
  instances.push(greenLine);

  return instances;
}

function formatNumberForCode(n: number): string {
  const s = n.toFixed(3);
  return s.replace(/\.?0+$/, '');
}
