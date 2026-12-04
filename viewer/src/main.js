/**
 * main.js — Application entry point: boots page controllers, router, and the Three.js/SparkRenderer workstation.
 */
import './style.css';
import * as THREE from 'three';
import * as CANNON from 'cannon-es';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { ViewHelper } from 'three/examples/jsm/helpers/ViewHelper.js';
import { SparkRenderer } from '@sparkjsdev/spark';
import { SceneBuilder } from './SceneBuilder.js';
import { PhysicsManager } from './PhysicsManager.js';
import { VRSessionManager } from './VRSessionManager.js';
import { VirtualCameraManager } from './VirtualCameraManager.js';
import { FPSControls } from './FPSControls.js';
import { router } from './router.js';
import { initHomePage } from './HomePage.js';
import { initJobsPage } from './JobsPage.js';
import { initOutputsPage } from './OutputsPage.js';
import { initPipelinePage } from './PipelinePage.js';
import { initTheme, getTheme } from './theme.js';

// ── Theme & Page controllers ─────────────────────────────────────────────────
initTheme();
initHomePage();
initJobsPage();
initOutputsPage();
initPipelinePage();

// ── Nav buttons ──────────────────────────────────────────────────────────────
const navHomeBtn = document.getElementById('nav-home-btn');
if (navHomeBtn) navHomeBtn.addEventListener('click', () => router.goHome());

const navRendererBtn = document.getElementById('nav-renderer-btn');
if (navRendererBtn) navRendererBtn.addEventListener('click', () => router.goRenderer());

// ── Lazy renderer init ───────────────────────────────────────────────────────
// Called by the router the first time the user navigates to #/renderer.
function initRenderer() {
    const appContainer = document.getElementById('app');

    // 1. Scene, Camera, Renderer
    const scene = new THREE.Scene();
    const applySceneTheme = (themeName) => {
        scene.background = new THREE.Color(themeName === 'light' ? 0xdce6f4 : 0x0b1215);
    };
    applySceneTheme(getTheme());

    const camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.2, 1000);
    camera.position.set(0, 1.5, 3);

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(window.devicePixelRatio);
    appContainer.appendChild(renderer.domElement);

    // 2. SparkRenderer
    const spark = new SparkRenderer({ 
        renderer,
        maxPixelRadius: 256
    });
    scene.add(spark);

    // 3. Lighting
    const ambientLight = new THREE.AmbientLight(0xffffff, 0.5);
    scene.add(ambientLight);
    const dirLight = new THREE.DirectionalLight(0xffffff, 1);
    dirLight.position.set(5, 10, 7);
    scene.add(dirLight);


    // 5. Camera controls
    const orbitControls = new OrbitControls(camera, renderer.domElement);
    orbitControls.enableDamping = true;
    orbitControls.dampingFactor = 0.05;

    const fpsControls = new FPSControls(camera, renderer.domElement);
    fpsControls.movementSpeed = 3;
    fpsControls.lookSpeed = 0.002;
    fpsControls.enabled = false; // start with orbit active

    let activeControls = orbitControls;

  const rendererHomeBtn = document.getElementById('renderer-home-btn');
  if (rendererHomeBtn) {
    rendererHomeBtn.addEventListener('click', () => router.goHome());
  }

  const togglePanelsBtn = document.getElementById('toggle-panels-btn');
  const rendererPageEl = document.getElementById('page-renderer');
  if (togglePanelsBtn && rendererPageEl) {
    togglePanelsBtn.addEventListener('click', () => {
      rendererPageEl.classList.toggle('panels-hidden');
    });
  }

  const orbitBtn = document.getElementById('toggle-camera-btn');
  const flyBtn = document.getElementById('toggle-fly-camera-btn');

  if (orbitBtn && flyBtn) {
    orbitBtn.addEventListener('click', () => {
      fpsControls.enabled = false;
      orbitControls.enabled = true;
      activeControls = orbitControls;
      orbitBtn.classList.add('active');
      flyBtn.classList.remove('active');
      
      window.cameraCollisionEnabled = false;
      window.activeRoomHitbox = null;
      window.activeRoomSize = null;
    });
    flyBtn.addEventListener('click', () => {
      orbitControls.enabled = false;
      fpsControls.enabled = true;
      activeControls = fpsControls;
      flyBtn.classList.add('active');
      orbitBtn.classList.remove('active');
      
      // Automatically find room boundaries and enable collisions when switching to Fly mode
      let roomHitbox = null;
      for (const [id, hitbox] of sceneBuilder.hitboxes.entries()) {
        if (hitbox.userData.label.toLowerCase().includes('background') || sceneBuilder.hitboxes.size === 1) {
          roomHitbox = hitbox;
          break;
        }
      }
      if (!roomHitbox && sceneBuilder.hitboxes.size > 0) {
        roomHitbox = Array.from(sceneBuilder.hitboxes.values())[0];
      }

      if (roomHitbox) {
        roomHitbox.geometry.computeBoundingBox();
        const size = new THREE.Vector3();
        roomHitbox.geometry.boundingBox.getSize(size);

        window.activeRoomHitbox = roomHitbox;
        window.activeRoomSize = size;
        window.cameraCollisionEnabled = true;
        console.log("Enabled camera bounds collisions dynamically!", size);
      }
    });
  }

    const resetCameraBtn = document.getElementById('reset-camera-btn');
    if (resetCameraBtn) {
        resetCameraBtn.addEventListener('click', () => {
            camera.position.set(0, 1.5, 3);
            orbitControls.target.set(0, 0, 0);
            orbitControls.update();
            camera.lookAt(0, 0, 0);
        });
    }

    // 6. Transform Controls (Gizmo)
    const transformControls = new TransformControls(camera, renderer.domElement);
    transformControls.setMode('translate');
    transformControls.setSize(0.8);
    scene.add(transformControls.getHelper());

    // Grid Helper (optional, active by default)
    let gridHelper = new THREE.GridHelper(
        50,
        50,
        getTheme() === 'light' ? 0x5c7cfa : 0x4f46e5,
        getTheme() === 'light' ? 0xb8c7dc : 0x334155
    );
    gridHelper.position.y = -0.01; // slightly below 0 to avoid z-fighting
    scene.add(gridHelper);

    window.addEventListener('theme:change', (ev) => {
        const nextTheme = ev.detail?.theme || getTheme();
        applySceneTheme(nextTheme);
        const wasVisible = gridHelper.visible;
        scene.remove(gridHelper);
        gridHelper.dispose();
        gridHelper = new THREE.GridHelper(
            50,
            50,
            nextTheme === 'light' ? 0x5c7cfa : 0x4f46e5,
            nextTheme === 'light' ? 0xb8c7dc : 0x334155
        );
        gridHelper.position.y = -0.01;
        gridHelper.visible = wasVisible;
        scene.add(gridHelper);
        if (vcManager) vcManager.gridHelper = gridHelper;
    });

    const toggleGridBtn = document.getElementById('toggle-grid-btn');
    if (toggleGridBtn) {
        toggleGridBtn.classList.toggle('active', gridHelper.visible);
        toggleGridBtn.addEventListener('click', () => {
            gridHelper.visible = !gridHelper.visible;
            toggleGridBtn.innerText = `Grid: ${gridHelper.visible ? 'ON' : 'OFF'}`;
            toggleGridBtn.classList.toggle('active', gridHelper.visible);
        });
    }

    // Room Mesh visibility configuration
    window.roomMeshVisible = false; // default off
    const toggleMeshBtn = document.getElementById('toggle-mesh-btn');
    if (toggleMeshBtn) {
        toggleMeshBtn.addEventListener('click', () => {
            window.roomMeshVisible = !window.roomMeshVisible;
            toggleMeshBtn.innerText = `Room Mesh: ${window.roomMeshVisible ? 'ON' : 'OFF'}`;
            toggleMeshBtn.classList.toggle('active', window.roomMeshVisible);

            // Toggle visibility of the room hitbox(es) and child boundary meshes
            for (const [id, hitbox] of sceneBuilder.hitboxes.entries()) {
                if (hitbox.userData.label.toLowerCase().includes('background') || sceneBuilder.hitboxes.size === 1) {
                    hitbox.material.visible = window.roomMeshVisible;
                    hitbox.material.opacity = window.roomMeshVisible ? 0.6 : 0.0;
                    if (hitbox.userData.edgeHelper) {
                        hitbox.userData.edgeHelper.visible = window.roomMeshVisible;
                    }
                    hitbox.traverse((child) => {
                        if (child !== hitbox) {
                            child.visible = window.roomMeshVisible;
                        }
                    });
                }
            }
        });
    }

    // Toggle 3D Gaussian Splatting model visibility (show mesh only)
    window.splatsVisible = true;
    const toggleSplatBtn = document.getElementById('toggle-splat-btn');
    if (toggleSplatBtn) {
        toggleSplatBtn.classList.toggle('active', window.splatsVisible);
        toggleSplatBtn.addEventListener('click', () => {
            window.splatsVisible = !window.splatsVisible;
            toggleSplatBtn.innerText = `Splat Model: ${window.splatsVisible ? 'ON' : 'OFF'}`;
            toggleSplatBtn.classList.toggle('active', window.splatsVisible);

            for (const splat of sceneBuilder.segments.values()) {
                splat.visible = window.splatsVisible;
            }
        });
    }

    // ── Navigation Area Visualizer ───────────────────────────────────────────
    let navAreaVisible = false;
    let walkablePointsMesh = null;
    let blockedPointsMesh = null;
    let baseWalkablePositions = null;
    let baseBlockedPositions = null;

    function generateNavigationGrid() {
        if (walkablePointsMesh) scene.remove(walkablePointsMesh);
        if (blockedPointsMesh) scene.remove(blockedPointsMesh);
        walkablePointsMesh = null;
        blockedPointsMesh = null;
        baseWalkablePositions = null;
        baseBlockedPositions = null;

        const bbox = new THREE.Box3();
        let hasGeometry = false;

        let roomHitbox = null;
        for (const hitbox of sceneBuilder.hitboxes.values()) {
            if (hitbox.userData.label.toLowerCase().includes('background') || sceneBuilder.hitboxes.size === 1) {
                roomHitbox = hitbox;
                break;
            }
        }
        if (!roomHitbox && sceneBuilder.hitboxes.size > 0) {
            roomHitbox = Array.from(sceneBuilder.hitboxes.values())[0];
        }

        if (roomHitbox) {
            roomHitbox.geometry.computeBoundingBox();
            bbox.copy(roomHitbox.geometry.boundingBox).applyMatrix4(roomHitbox.matrixWorld);
            hasGeometry = true;
        } else {
            for (const segment of sceneBuilder.segments.values()) {
                if (segment.geometry) {
                    if (!segment.geometry.boundingBox) segment.geometry.computeBoundingBox();
                    const segBox = segment.geometry.boundingBox.clone().applyMatrix4(segment.matrixWorld);
                    bbox.union(segBox);
                    hasGeometry = true;
                }
            }
        }

        if (!hasGeometry) {
            bbox.set(
                new THREE.Vector3(-4, -1, -4),
                new THREE.Vector3(4, 2.5, 4)
            );
        }

        const min = bbox.min;
        const max = bbox.max;
        const width = max.x - min.x;
        const depth = max.z - min.z;

        const step = 0.25;
        const cols = Math.min(50, Math.max(8, Math.floor(width / step)));
        const rows = Math.min(50, Math.max(8, Math.floor(depth / step)));
        const dx = width / cols;
        const dz = depth / rows;

        const walkablePositions = [];
        const blockedPositions = [];

        const hitboxes = Array.from(sceneBuilder.hitboxes.values());
        const floorMeshes = hitboxes.filter(h => h.userData.label.toLowerCase().includes('background') || hitboxes.length === 1);
        const obstacleMeshes = hitboxes.filter(h => !floorMeshes.includes(h));

        const raycaster = new THREE.Raycaster();
        const downDir = new THREE.Vector3(0, -1, 0);

        for (let r = 0; r <= rows; r++) {
            for (let c = 0; c <= cols; c++) {
                const x = min.x + c * dx;
                const z = min.z + r * dz;

                const rayOrigin = new THREE.Vector3(x, max.y + 0.5, z);
                raycaster.set(rayOrigin, downDir);

                let hitFloor = false;
                let floorY = min.y;

                if (floorMeshes.length > 0) {
                    const floorIntersects = raycaster.intersectObjects(floorMeshes, true);
                    if (floorIntersects.length > 0) {
                        hitFloor = true;
                        floorY = floorIntersects[0].point.y;
                    }
                } else {
                    hitFloor = true;
                }

                if (!hitFloor) {
                    blockedPositions.push(x, min.y + 0.04, z);
                    continue;
                }

                const pointHeight = floorY + 0.04;
                const point3D = new THREE.Vector3(x, pointHeight, z);
                let blocked = false;

                // 1. Raycast up to check for overhead obstructions
                raycaster.set(new THREE.Vector3(x, floorY + 0.02, z), new THREE.Vector3(0, 1, 0));
                const overheadIntersects = raycaster.intersectObjects(obstacleMeshes, true);
                if (overheadIntersects.length > 0) {
                    if (overheadIntersects[0].distance < 1.4) {
                        blocked = true;
                    }
                }

                // 2. Check proximity to obstacle hitboxes
                if (!blocked) {
                    for (const obstacle of obstacleMeshes) {
                        if (!obstacle.geometry.boundingBox) obstacle.geometry.computeBoundingBox();
                        const obstacleBbox = obstacle.geometry.boundingBox.clone().applyMatrix4(obstacle.matrixWorld);
                        
                        const expandedBox = obstacleBbox.clone();
                        expandedBox.min.x -= 0.35;
                        expandedBox.min.z -= 0.35;
                        expandedBox.max.x += 0.35;
                        expandedBox.max.z += 0.35;

                        if (expandedBox.containsPoint(point3D)) {
                            blocked = true;
                            break;
                        }
                    }
                }

                if (blocked) {
                    blockedPositions.push(x, pointHeight, z);
                } else {
                    walkablePositions.push(x, pointHeight, z);
                }
            }
        }

        function createGasTexture() {
            const canvas = document.createElement('canvas');
            canvas.width = 64;
            canvas.height = 64;
            const ctx = canvas.getContext('2d');
            const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
            grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
            grad.addColorStop(0.3, 'rgba(255, 255, 255, 0.7)');
            grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
            ctx.fillStyle = grad;
            ctx.fillRect(0, 0, 64, 64);
            return new THREE.CanvasTexture(canvas);
        }

        const gasTexture = createGasTexture();

        if (walkablePositions.length > 0) {
            const geom = new THREE.BufferGeometry();
            baseWalkablePositions = new Float32Array(walkablePositions);
            geom.setAttribute('position', new THREE.BufferAttribute(baseWalkablePositions.slice(), 3));
            
            const mat = new THREE.PointsMaterial({
                color: 0x00d2ff, // Cyan blue
                size: 0.35,
                map: gasTexture,
                transparent: true,
                opacity: 0.45,
                depthWrite: false,
                blending: THREE.AdditiveBlending
            });
            walkablePointsMesh = new THREE.Points(geom, mat);
            scene.add(walkablePointsMesh);
        }

        if (blockedPositions.length > 0) {
            const geom = new THREE.BufferGeometry();
            baseBlockedPositions = new Float32Array(blockedPositions);
            geom.setAttribute('position', new THREE.BufferAttribute(baseBlockedPositions.slice(), 3));
            
            const mat = new THREE.PointsMaterial({
                color: 0xff3b3b, // Red
                size: 0.35,
                map: gasTexture,
                transparent: true,
                opacity: 0.4,
                depthWrite: false,
                blending: THREE.AdditiveBlending
            });
            blockedPointsMesh = new THREE.Points(geom, mat);
            scene.add(blockedPointsMesh);
        }
    }

    const toggleNavAreaBtn = document.getElementById('toggle-nav-area-btn');
    if (toggleNavAreaBtn) {
        toggleNavAreaBtn.addEventListener('click', () => {
            navAreaVisible = !navAreaVisible;
            toggleNavAreaBtn.innerText = `Grid Nav: ${navAreaVisible ? 'ON' : 'OFF'}`;
            toggleNavAreaBtn.classList.toggle('active', navAreaVisible);

            if (navAreaVisible) {
                generateNavigationGrid();
            } else {
                if (walkablePointsMesh) scene.remove(walkablePointsMesh);
                if (blockedPointsMesh) scene.remove(blockedPointsMesh);
                walkablePointsMesh = null;
                blockedPointsMesh = null;
                baseWalkablePositions = null;
                baseBlockedPositions = null;
            }
        });
    }

    function disableControls() {
        orbitControls.enabled = false;
        fpsControls.enabled = false;
    }
    function enableControls() {
        if (activeControls === orbitControls) {
            orbitControls.enabled = true;
        } else {
            fpsControls.enabled = true;
        }
    }

    // 7. Scene Builder & Physics
    const physicsManager = new PhysicsManager();
    const sceneBuilder = new SceneBuilder(scene, camera, transformControls, disableControls, enableControls, physicsManager);

    // 7.5 Global Renderer Undo Stack
    window.rendererUndoStack = [];
    const undoRendererBtn = document.getElementById('renderer-undo-btn');
    function updateUndoButtonState() {
        if (!undoRendererBtn) return;
        const count = window.rendererUndoStack.length;
        undoRendererBtn.disabled = count === 0;
        undoRendererBtn.title = count > 0
            ? `Undo: ${window.rendererUndoStack[count - 1].label} (Ctrl+Z)`
            : 'Nothing to undo (Ctrl+Z)';
    }
    window.pushRendererUndo = (action) => {
        window.rendererUndoStack.push(action);
        if (window.rendererUndoStack.length > 50) window.rendererUndoStack.shift();
        updateUndoButtonState();
    };
    window.performRendererUndo = () => {
        const action = window.rendererUndoStack.pop();
        if (action && typeof action.undo === 'function') {
            action.undo();
        }
        updateUndoButtonState();
    };
    if (undoRendererBtn) {
        undoRendererBtn.addEventListener('click', () => window.performRendererUndo());
    }
    window.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
            if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;
            if (!document.getElementById('page-renderer')?.classList.contains('active')) return;
            e.preventDefault();
            window.performRendererUndo();
        }
    });
    
  window.addEventListener('route:renderer', (e) => {
    const segMatch = e.detail.hash ? e.detail.hash.match(/\?seg=([^&]+)/) : null;
    const alignMatch = e.detail.hash ? e.detail.hash.match(/\?align=([^&]+)/) : null;
    const vcamMatch = e.detail.hash ? e.detail.hash.match(/\?vcam=([^&]+)/) : null;
    if (segMatch) {
      const jobId = segMatch[1];
      sceneBuilder.loadSegmentedPly(jobId);
    } else if (alignMatch) {
      const jobId = alignMatch[1];
      sceneBuilder.loadPointCloudForAlignment(jobId);
    } else if (vcamMatch) {
      const jobId = vcamMatch[1];
      sceneBuilder.loadSplatForVcam(jobId);
      vcManager.enterVcamSubmitMode(jobId);
    } else if (!sceneBuilder.alignmentJobId) {
      // Only load manifest if we didn't just align something
      const manifestUrl = sessionStorage.getItem('vit_manifest_url');
      if (manifestUrl) {
          sceneBuilder.clearScene();
          sceneBuilder.loadFromManifest();
      }
    }
  });

  // Setup alignment start hook
  sceneBuilder.onAlignmentStart = () => {
    window.cameraCollisionEnabled = false;
    window.activeRoomHitbox = null;
    window.activeRoomSize = null;

    // Put camera outside of the object
    camera.position.set(0, 1.5, 3);
    orbitControls.target.set(0, 0, 0);
    orbitControls.update();
    camera.lookAt(0, 0, 0);

    fpsControls.enabled = false;
    orbitControls.enabled = true;
    activeControls = orbitControls;

    if (orbitBtn) {
      orbitBtn.classList.add('active');
      if (flyBtn) flyBtn.classList.remove('active');
    }
  };

    // 8.1 Setup Scene Alignment Rotations
    const rotations = [
        { id: 'rot-x-plus', axis: 'x', angle: Math.PI / 2 },
        { id: 'rot-x-minus', axis: 'x', angle: -Math.PI / 2 },
        { id: 'rot-y-plus', axis: 'y', angle: Math.PI / 2 },
        { id: 'rot-y-minus', axis: 'y', angle: -Math.PI / 2 },
        { id: 'rot-z-plus', axis: 'z', angle: Math.PI / 2 },
        { id: 'rot-z-minus', axis: 'z', angle: -Math.PI / 2 },
    ];
    rotations.forEach(r => {
        const btn = document.getElementById(r.id);
        if (btn) {
            btn.addEventListener('click', () => {
                const splat = Array.from(sceneBuilder.segments.values())[0];
                const beforePos = splat ? splat.position.clone() : null;
                const beforeQuat = splat ? splat.quaternion.clone() : null;
                sceneBuilder.rotateScene(r.axis, r.angle);
                if (splat && beforePos && beforeQuat) {
                    window.pushRendererUndo({
                        label: `Rotate ${r.axis.toUpperCase()}`,
                        undo: () => {
                            splat.position.copy(beforePos);
                            splat.quaternion.copy(beforeQuat);
                        }
                    });
                }
            });
        }
    });

    const alignPanel = document.querySelector('.scene-align-panel');
    const confirmAlignBtn = document.getElementById('confirm-align-btn');
    if (confirmAlignBtn && alignPanel) {
        confirmAlignBtn.addEventListener('click', () => {
            // 1. Create collision mesh for local splat if hitboxes are empty (meaning single unsegmented PLY)
            if (sceneBuilder.hitboxes.size === 0) {
                sceneBuilder.createCollisionMeshForLocalSplat();
            }

            alignPanel.style.display = 'none';
            sceneBuilder.endAlignmentMode();

            // 2. Locate the room boundary hitbox
            let roomHitbox = null;
            for (const [id, hitbox] of sceneBuilder.hitboxes.entries()) {
                if (hitbox.userData.label.toLowerCase().includes('background') || sceneBuilder.hitboxes.size === 1) {
                    roomHitbox = hitbox;
                    break;
                }
            }
            if (!roomHitbox && sceneBuilder.hitboxes.size > 0) {
                roomHitbox = Array.from(sceneBuilder.hitboxes.values())[0];
            }

            // 3. Teleport camera inside the room and activate collision physics
            if (roomHitbox) {
                roomHitbox.geometry.computeBoundingBox();
                const size = new THREE.Vector3();
                roomHitbox.geometry.boundingBox.getSize(size);

                // Teleport camera inside: center of room
                const targetPos = roomHitbox.position.clone();
                // Add a small height offset (eye level)
                targetPos.y += 0.2;
                camera.position.copy(targetPos);

                // Switch to FPS controls
                orbitControls.enabled = false;
                fpsControls.enabled = true;
                activeControls = fpsControls;
                const toggleCameraBtn = document.getElementById('toggle-camera-btn');
                if (toggleCameraBtn) {
                    toggleCameraBtn.innerText = 'Camera: Fly (WASD + Right-drag)';
                }

                // Enable camera room boundary collision checks
                window.activeRoomHitbox = roomHitbox;
                window.activeRoomSize = size;
                window.cameraCollisionEnabled = true;

                console.log("Teleported camera inside room and enabled room boundaries!", targetPos, size);
            }
        });
    }
    // 8. Virtual Camera Manager
    const vcManager = new VirtualCameraManager(scene, camera, renderer, transformControls, orbitControls, gridHelper);
    sceneBuilder.setVirtualCameraManager(vcManager);

    const vcCloseBtn = document.getElementById('vc-close-btn');
    if (vcCloseBtn) {
        vcCloseBtn.addEventListener('click', () => {
            const toggleVcBtn = document.getElementById('toggle-vc-btn');
            if (toggleVcBtn) toggleVcBtn.click();
        });
    }

    // View Helper Gizmo
    const viewHelper = new ViewHelper(camera, renderer.domElement);
    
    renderer.domElement.addEventListener('pointerup', (event) => {
        viewHelper.center.copy(orbitControls.target);
        viewHelper.handleClick(event);
    });

    // 8.5. VR Manager
    const vrManager = new VRSessionManager(renderer, scene, camera, sceneBuilder.hitboxes, physicsManager, sceneBuilder);

    // 9. File Upload
    const loadFileBtn = document.getElementById('load-file-btn');
    const fileInput   = document.getElementById('file-input');
    if (loadFileBtn && fileInput) {
        loadFileBtn.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', (event) => {
            const file = event.target.files[0];
            if (file) sceneBuilder.loadFromFile(file);
            fileInput.value = '';
        });
    }

    // 9.5 Camera View Animation Shortcuts (1, 2, 3)
    let isAnimatingCamera = false;
    let cameraAnimStartPosition = new THREE.Vector3();
    let cameraAnimStartQuaternion = new THREE.Quaternion();
    let cameraAnimTargetPosition = new THREE.Vector3();
    let cameraAnimTargetQuaternion = new THREE.Quaternion();
    let cameraAnimProgress = 0;
    const animDuration = 0.3; // seconds

    window.addEventListener('keydown', (event) => {
        // Ignore if typing in an input
        if (['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName)) return;

        const activeObject = transformControls.object;
        const targetPos = activeObject ? activeObject.position.clone() : new THREE.Vector3().copy(orbitControls.target);
        const distance = Math.max(1.5, camera.position.distanceTo(targetPos));
        let handled = false;

        if (event.code === 'Digit1') {
            // Right View (+X)
            cameraAnimTargetPosition.set(targetPos.x + distance, targetPos.y, targetPos.z);
            handled = true;
        } else if (event.code === 'Digit2') {
            // Top View (+Y)
            cameraAnimTargetPosition.set(targetPos.x, targetPos.y + distance, targetPos.z);
            handled = true;
        } else if (event.code === 'Digit3') {
            // Front View (+Z)
            cameraAnimTargetPosition.set(targetPos.x, targetPos.y, targetPos.z + distance);
            handled = true;
        }

        if (handled) {
            // Update orbit controls target to pivot around the selected object
            orbitControls.target.copy(targetPos);

            // Calculate target quaternion to look at the center
            const dummyCamera = camera.clone();
            dummyCamera.position.copy(cameraAnimTargetPosition);
            dummyCamera.up.set(0, 1, 0);
            if (event.code === 'Digit2') dummyCamera.up.set(0, 0, -1); // Prevent gimbal lock for top view
            dummyCamera.lookAt(targetPos);
            cameraAnimTargetQuaternion.copy(dummyCamera.quaternion);

            cameraAnimStartPosition.copy(camera.position);
            cameraAnimStartQuaternion.copy(camera.quaternion);

            isAnimatingCamera = true;
            cameraAnimProgress = 0;
            
            // Force orbit controls if fly controls were active
            if (fpsControls.enabled) {
                fpsControls.enabled = false;
                orbitControls.enabled = true;
                activeControls = orbitControls;
                if (orbitBtn) orbitBtn.classList.add('active');
                if (flyBtn) flyBtn.classList.remove('active');
            }
        }
    });

    // 9.6 Physics Toggle
    const togglePhysicsBtn = document.getElementById('toggle-physics-btn');
    window.physicsEnabled = false; // default off
    if (togglePhysicsBtn) {
        togglePhysicsBtn.addEventListener('click', () => {
            window.physicsEnabled = !window.physicsEnabled;
            togglePhysicsBtn.innerText = `Physics: ${window.physicsEnabled ? 'ON' : 'OFF'}`;
            if (window.physicsEnabled) {
                togglePhysicsBtn.classList.add('active');
            } else {
                togglePhysicsBtn.classList.remove('active');
            }

            if (window.physicsEnabled && physicsManager) {
                // Wake up all bodies so they start falling!
                for (const [id, body] of physicsManager.bodies.entries()) {
                    body.wakeUp();
                }
            } else if (physicsManager) {
                // Freeze them when turned off
                for (const [id, body] of physicsManager.bodies.entries()) {
                    if (body.mass > 0) {
                        body.velocity.set(0,0,0);
                        body.angularVelocity.set(0,0,0);
                    }
                }
            }
        });
    }

    // 10. Animation Loop & FPS counter
    const fpsCounter = document.getElementById('fps-counter');
    const clock = new THREE.Clock();
    let lastTime = performance.now();
    let frames = 0;

    function animate() {
        const delta = clock.getDelta();

        // Animate grid navigation gas particles
        if (navAreaVisible) {
            const time = clock.getElapsedTime();
            if (walkablePointsMesh && baseWalkablePositions) {
                const posAttr = walkablePointsMesh.geometry.attributes.position;
                const arr = posAttr.array;
                for (let i = 0; i < arr.length; i += 3) {
                    const x = arr[i];
                    const z = arr[i + 2];
                    const baseY = baseWalkablePositions[i + 1];
                    arr[i + 1] = baseY + Math.sin(time * 1.5 + x * 4 + z * 4) * 0.03;
                }
                posAttr.needsUpdate = true;
            }
            if (blockedPointsMesh && baseBlockedPositions) {
                const posAttr = blockedPointsMesh.geometry.attributes.position;
                const arr = posAttr.array;
                for (let i = 0; i < arr.length; i += 3) {
                    const x = arr[i];
                    const z = arr[i + 2];
                    const baseY = baseBlockedPositions[i + 1];
                    arr[i + 1] = baseY + Math.sin(time * 1.5 + x * 4 + z * 4) * 0.03;
                }
                posAttr.needsUpdate = true;
            }
        }

        if (isAnimatingCamera) {
            cameraAnimProgress += delta / animDuration;
            if (cameraAnimProgress >= 1) {
                cameraAnimProgress = 1;
                isAnimatingCamera = false;
            }
            // Ease-out cubic
            const t = 1 - Math.pow(1 - cameraAnimProgress, 3);
            camera.position.lerpVectors(cameraAnimStartPosition, cameraAnimTargetPosition, t);
            camera.quaternion.slerpQuaternions(cameraAnimStartQuaternion, cameraAnimTargetQuaternion, t);
            
            orbitControls.update();
            viewHelper.center.copy(orbitControls.target);
        } else if (activeControls === orbitControls) {
            if (viewHelper.animating) {
                viewHelper.update(delta);
            } else {
                orbitControls.update();
                viewHelper.center.copy(orbitControls.target);
            }
        } else {
            const prevCamPos = camera.position.clone();
            fpsControls.update(delta);

            // 1. Constrain camera against scene objects and detailed room geometry (raycasting in movement direction)
            if (window.cameraCollisionEnabled && sceneBuilder.hitboxes.size > 0) {
                const checkDistance = 0.35; // user collision radius
                const moveDir = new THREE.Vector3().subVectors(camera.position, prevCamPos);
                const moveDist = moveDir.length();
                
                if (moveDist > 0.0001) {
                    moveDir.normalize();
                    const raycaster = new THREE.Raycaster();
                    let collisionDetected = false;
                    let hitNormal = null;
                    let intersects = null;
                    
                    // Test at 3 heights: eye-level, table-level, and chair-level
                    const heights = [0.0, -0.4, -0.8];
                    
                    for (const hOffset of heights) {
                        const startPos = prevCamPos.clone();
                        startPos.y += hOffset;
                        
                        raycaster.set(startPos, moveDir);
                        
                        intersects = raycaster.intersectObjects(Array.from(sceneBuilder.hitboxes.values()), true);
                        if (intersects.length > 0) {
                            const hit = intersects[0];
                            if (hit.distance < checkDistance) {
                                if (hit.face && hit.face.normal) {
                                    const worldNormal = hit.face.normal.clone().applyQuaternion(hit.object.quaternion);
                                    if (worldNormal.dot(moveDir) < 0) {
                                        collisionDetected = true;
                                        hitNormal = worldNormal;
                                        break;
                                    }
                                } else {
                                    collisionDetected = true;
                                    break;
                                }
                            }
                        }
                    }
                    
                    if (collisionDetected) {
                        if (intersects && intersects.length > 0) {
                            const hit = intersects[0];
                            const norm = hit.face ? hit.face.normal.clone().applyQuaternion(hit.object.quaternion) : null;
                            console.warn("COLLISION BLOCKED:", {
                                label: hit.object.userData.label || "unknown",
                                distance: hit.distance,
                                normal: norm ? [norm.x.toFixed(2), norm.y.toFixed(2), norm.z.toFixed(2)] : null,
                                moveDir: [moveDir.x.toFixed(2), moveDir.y.toFixed(2), moveDir.z.toFixed(2)],
                                dot: norm ? norm.dot(moveDir).toFixed(2) : null,
                                camPos: [camera.position.x.toFixed(2), camera.position.y.toFixed(2), camera.position.z.toFixed(2)]
                            });
                        }
                        
                        if (hitNormal) {
                            // Slide smoothly along the wall normal
                            const moveVec = new THREE.Vector3().subVectors(camera.position, prevCamPos);
                            const penetration = moveVec.dot(hitNormal);
                            moveVec.sub(hitNormal.clone().multiplyScalar(penetration));
                            camera.position.copy(prevCamPos).add(moveVec);
                        } else {
                            camera.position.copy(prevCamPos);
                        }
                    }
                }
            }
        }

        if (window.physicsEnabled) {
            physicsManager.update(delta, sceneBuilder.hitboxes);
            sceneBuilder.syncSplatsToHitboxes();
        }
        
        // VR controller step
        vrManager.update(delta);

        // Pause main render while VirtualCameraManager is exporting
        if (!vcManager.isExporting) {
            renderer.render(scene, camera);
            if (!renderer.xr.isPresenting) {
                renderer.autoClear = false;
                viewHelper.render(renderer);
                renderer.autoClear = true;
            }
        }

        if (sceneBuilder.isAligning) {
            sceneBuilder.renderAlignmentGizmo();
        }

        // FPS
        const time = performance.now();
        frames++;
        if (time >= lastTime + 1000) {
            if (fpsCounter) fpsCounter.innerText = Math.round((frames * 1000) / (time - lastTime)).toString();
            lastTime = time;
            frames = 0;
        }
    }

    renderer.setAnimationLoop(animate);

    // 11. Handle resize
    window.addEventListener('resize', () => {
        camera.aspect = window.innerWidth / window.innerHeight;
        camera.updateProjectionMatrix();
        renderer.setSize(window.innerWidth, window.innerHeight);
    });
}

// ── Boot the router ──────────────────────────────────────────────────────────
router.onRendererNeeded(initRenderer);
router.init();
