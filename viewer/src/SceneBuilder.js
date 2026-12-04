/**
 * SceneBuilder.js — Loads 3DGS manifests/PLYs, manages semantic labels, selection, gizmos, and pipeline edits.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { ManifestLoader } from './ManifestLoader.js';
import { SplatMesh, RgbaArray, dyno } from '@sparkjsdev/spark';

const EYE_OPEN_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none; display:block;"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path><circle cx="12" cy="12" r="3"></circle></svg>`;

const EYE_CLOSED_SVG = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="pointer-events:none; display:block; opacity: 0.4;"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path><line x1="1" y1="1" x2="23" y2="23"></line></svg>`;

// Generate distinct colors for up to 256 labels using golden ratio (identical to SuperSplat)
const LABEL_PALETTE = Array.from({ length: 256 }, (_, i) => {
    if (i === 0) return [128, 128, 128, 204]; // Grey background for label 0 (80% blend)
    const h = (i * 0.618033988749895) % 1.0;
    const s = 0.8;
    const v = 0.95;
    const i2 = Math.floor(h * 6);
    const f = h * 6 - i2;
    const p = v * (1 - s);
    const q = v * (1 - f * s);
    const t = v * (1 - (1 - f) * s);
    let r = 0, g = 0, b = 0;
    switch (i2 % 6) {
        case 0: r = v, g = t, b = p; break;
        case 1: r = q, g = v, b = p; break;
        case 2: r = p, g = v, b = t; break;
        case 3: r = p, g = q, b = v; break;
        case 4: r = t, g = p, b = v; break;
        case 5: r = v, g = p, b = q; break;
    }
    return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), 204];
});

export class SceneBuilder {
    constructor(scene, camera, transformControls, disableControlsFn, enableControlsFn, physicsManager) {
        this.scene = scene;
        this.camera = camera;
        this.transformControls = transformControls;
        this.disableControls = disableControlsFn;
        this.enableControls = enableControlsFn;
        this.physicsManager = physicsManager;

        this.segments = new Map();       // id -> splatMesh
        this.hitboxes = new Map();       // id -> hitbox mesh
        this.originalPositions = new Map(); // id -> { hitbox: Vector3, splat: Vector3, hitboxQuat: Quaternion, splatQuat: Quaternion }

        this.raycaster = new THREE.Raycaster();
        this.mouse = new THREE.Vector2();
        this.tooltip = document.getElementById('tooltip');
        
        this.interactionMode = false;
        this.labelsMode = false;
        this.showHulls = false;
        this.showBoundaryBox = false;
        this.singlePlyLabels = null;
        this.singlePlyRgbaArray = null;
        this.hiddenLabelIds = new Set();
        this.isManifestScene = false;
        this.gizmoMode = 'translate';
        this.rectSelectMode = false;
        this.selectedId = null;
        this.deletedRegions = []; // Store { matrixWorld, rect: [xmin, ymin, xmax, ymax] }
        
        this.setupRaycasting();
        this.setupInteractionToggle();
        this.setupLabelsToggle();
        this.setupSelection();
        this.setupGizmoModeToggle();
        this.setupRectSelectionToggle();
        this.setupResetButtons();
        this.setupGizmoSync();
        this.setupRectSelection();
        this.setupHullToggle();
        this.setupBoundaryToggle();
    }

    // ── PLY Label Parsing ───────────────────────────────────────────────────
    async parsePlyLabels(file) {
        try {
            const headerSlice = file.slice(0, 65536);
            const headerText = await headerSlice.text();
            let headerEndIdx = headerText.indexOf('end_header\n');
            let headerEndLen = 'end_header\n'.length;
            if (headerEndIdx === -1) {
                headerEndIdx = headerText.indexOf('end_header\r\n');
                headerEndLen = 'end_header\r\n'.length;
            }
            if (headerEndIdx === -1) return null;

            const header = headerText.substring(0, headerEndIdx + headerEndLen);
            const lines = header.split(/\r?\n/);

            const TYPE_SIZES = {
                'char': 1, 'uchar': 1, 'int8': 1, 'uint8': 1,
                'short': 2, 'ushort': 2, 'int16': 2, 'uint16': 2,
                'int': 4, 'uint': 4, 'int32': 4, 'uint32': 4, 'float': 4,
                'double': 8, 'int64': 8, 'uint64': 8
            };

            let inVertex = false;
            let numVertices = 0;
            let vertexSize = 0;
            let labelOffset = -1;
            let labelType = '';
            let fDcOffset = -1;
            let redOffset = -1;
            let greenOffset = -1;
            let blueOffset = -1;
            let redType = '';
            let greenType = '';
            let blueType = '';
            let opacityOffset = -1;

            for (const line of lines) {
                const parts = line.trim().split(/\s+/);
                if (parts[0] === 'element' && parts[1] === 'vertex') {
                    inVertex = true;
                    numVertices = parseInt(parts[2], 10);
                } else if (parts[0] === 'element') {
                    inVertex = false;
                } else if (inVertex && parts[0] === 'property') {
                    const type = parts[1];
                    const name = parts[2];
                    const size = TYPE_SIZES[type] || 4;
                    if (name === 'label' || name === 'scalar_label' || name === 'segment_id') {
                        labelOffset = vertexSize;
                        labelType = type;
                    } else if (name === 'f_dc_0') {
                        fDcOffset = vertexSize;
                    } else if (name === 'red' || name === 'r') {
                        redOffset = vertexSize;
                        redType = type;
                    } else if (name === 'green' || name === 'g') {
                        greenOffset = vertexSize;
                        greenType = type;
                    } else if (name === 'blue' || name === 'b') {
                        blueOffset = vertexSize;
                        blueType = type;
                    } else if (name === 'opacity') {
                        opacityOffset = vertexSize;
                    }
                    vertexSize += size;
                }
            }

            if (labelOffset === -1 || numVertices === 0) return null;

            const headerByteLength = new TextEncoder().encode(header).length;
            const arrayBuffer = await file.arrayBuffer();
            const dataView = new DataView(arrayBuffer, headerByteLength);

            const labels = new Uint32Array(numVertices);
            const origRgba = new Uint8Array(numVertices * 4);

            const isUint8 = (labelType === 'uchar' || labelType === 'uint8' || labelType === 'char' || labelType === 'int8');
            const isUint16 = (labelType === 'ushort' || labelType === 'uint16' || labelType === 'short' || labelType === 'int16');
            const isFloat = (labelType === 'float');

            const hasFdc = (fDcOffset !== -1);
            const hasRgb = (redOffset !== -1 && greenOffset !== -1 && blueOffset !== -1);
            const redIsFloat = (redType === 'float' || redType === 'float32' || redType === 'double');
            const greenIsFloat = (greenType === 'float' || greenType === 'float32' || greenType === 'double');
            const blueIsFloat = (blueType === 'float' || blueType === 'float32' || blueType === 'double');
            const hasOpacity = (opacityOffset !== -1);
            const C0 = 0.28209479177387814;

            const uniqueSet = new Set();
            for (let i = 0; i < numVertices; i++) {
                const pos = i * vertexSize;

                // 1. Label
                let val;
                if (isUint8) val = dataView.getUint8(pos + labelOffset);
                else if (isUint16) val = dataView.getUint16(pos + labelOffset, true);
                else if (isFloat) val = Math.round(dataView.getFloat32(pos + labelOffset, true));
                else val = dataView.getUint32(pos + labelOffset, true);
                labels[i] = val;
                uniqueSet.add(val);

                // 2. RGB
                let r = 255, g = 255, b = 255;
                if (hasFdc) {
                    const f0 = dataView.getFloat32(pos + fDcOffset + 0, true);
                    const f1 = dataView.getFloat32(pos + fDcOffset + 4, true);
                    const f2 = dataView.getFloat32(pos + fDcOffset + 8, true);
                    r = Math.min(255, Math.max(0, Math.round((0.5 + C0 * f0) * 255)));
                    g = Math.min(255, Math.max(0, Math.round((0.5 + C0 * f1) * 255)));
                    b = Math.min(255, Math.max(0, Math.round((0.5 + C0 * f2) * 255)));
                } else if (hasRgb) {
                    r = redIsFloat ? Math.round(dataView.getFloat32(pos + redOffset, true) * 255) : dataView.getUint8(pos + redOffset);
                    g = greenIsFloat ? Math.round(dataView.getFloat32(pos + greenOffset, true) * 255) : dataView.getUint8(pos + greenOffset);
                    b = blueIsFloat ? Math.round(dataView.getFloat32(pos + blueOffset, true) * 255) : dataView.getUint8(pos + blueOffset);
                }

                // 3. Opacity (Alpha)
                let a = 255;
                if (hasOpacity) {
                    const rawOp = dataView.getFloat32(pos + opacityOffset, true);
                    a = Math.min(255, Math.max(0, Math.round((1.0 / (1.0 + Math.exp(-rawOp))) * 255)));
                }

                const off = i * 4;
                origRgba[off + 0] = r;
                origRgba[off + 1] = g;
                origRgba[off + 2] = b;
                origRgba[off + 3] = a;
            }
            const uniqueLabels = Array.from(uniqueSet).sort((a, b) => a - b);
            return { numVertices, labels, uniqueLabels, origRgba };
        } catch (e) {
            console.warn("Failed to parse PLY labels:", e);
            return null;
        }
    }

    setVirtualCameraManager(vcManager) {
        this.vcManager = vcManager;
    }

    // ── File Upload ─────────────────────────────────────────────────────────
    async loadFromFile(file) {
        this.clearScene();
        this.currentLocalFile = file;
        
        const statusEl = document.getElementById('scene-status');
        const countEl = document.getElementById('segment-count');

        if (statusEl) statusEl.innerText = `Loading ${file.name}...`;

        // Check if file is a valid 3D Gaussian Splat PLY
        const headerSlice = file.slice(0, 65536);
        const headerText = await headerSlice.text();
        const isGaussianSplat = headerText.includes('scale_0') || headerText.includes('f_dc_0') || headerText.includes('opacity');
        if (!isGaussianSplat && file.name.endsWith('.ply')) {
            const msg = `Notice: "${file.name}" is a raw point cloud (e.g. from CloudCompare), not a 3D Gaussian Splat (.ply). 3DGS renderer requires Gaussian splats with scales and opacities (such as full_scene_labeled.ply or point_cloud.ply).`;
            console.warn(msg);
            if (statusEl) statusEl.innerText = msg;
            alert(msg);
        }

        // Check for embedded semantic segmentation labels
        const parsedLabels = await this.parsePlyLabels(file);

        const url = URL.createObjectURL(file);
        const splat = new SplatMesh({ url: url, raycastable: true });
        splat.quaternion.set(1, 0, 0, 0);

        splat.userData = {
            id: Date.now(),
            label: file.name,
            movable: false,
            hasBakedLabels: !!parsedLabels
        };

        this.scene.add(splat);
        this.segments.set(splat.userData.id, splat);

        if (parsedLabels) {
            this.singlePlyLabels = parsedLabels;
            this.hiddenLabelIds = new Set();
            if (countEl) countEl.innerText = parsedLabels.uniqueLabels.length.toString();

            // Try to resolve label names from job or session
            let labelMap = {};
            const activeJobId = this.currentJobId || this.alignmentJobId || sessionStorage.getItem('vit_job_id');
            if (activeJobId) {
                try {
                    let res = await fetch(`http://${window.location.hostname}:8000/jobs/${activeJobId}/segmentation/label_map.json`);
                    if (!res.ok) {
                        res = await fetch(`http://${window.location.hostname}:8000/jobs/${activeJobId}/label_map.json`);
                    }
                    if (res.ok) labelMap = await res.json();
                } catch (e) {}
            }

            this.populateSceneGraphForSinglePly(parsedLabels.uniqueLabels, labelMap);
            this.setupSinglePlyLabelShader(splat);
        } else {
            this.singlePlyLabels = null;
            if (countEl) countEl.innerText = this.segments.size.toString();
        }

        if (statusEl && isGaussianSplat) statusEl.innerText = `Loaded: ${file.name}`;
        
        this.currentLocalFile = file;
        this.showEditingCard(false, null);
        
        const interactionCard = document.getElementById('card-interaction');
        if (interactionCard) interactionCard.style.display = 'flex';
        
        const vrBtn = document.getElementById('enter-vr-btn');
        if (vrBtn) vrBtn.disabled = false;

        if (splat.initialized && typeof splat.initialized.then === 'function') {
            splat.initialized.then(() => {
                URL.revokeObjectURL(url);
                if (statusEl && isGaussianSplat && splat.numSplats) {
                    statusEl.innerText = `Loaded: ${file.name} (${splat.numSplats.toLocaleString()} splats)`;
                }
            }).catch(e => {
                console.error("Error initializing splat:", e);
                URL.revokeObjectURL(url);
            });
        }
    }

    async loadSegmentedPly(jobId) {
        const statusEl = document.getElementById('scene-status');
        if (statusEl) statusEl.innerText = `Loading segmented point cloud for Job ${jobId.slice(0, 8)}...`;
        
        try {
            this.clearScene();
            this.currentJobId = jobId;
            sessionStorage.setItem('vit_job_id', jobId);

            const url = `http://${window.location.hostname}:8000/download/${jobId}/4`;
            const res = await fetch(url);
            if (!res.ok) throw new Error("Could not download segmented point cloud");
            
            const blob = await res.blob();
            const file = new File([blob], 'labelled_point_cloud.ply');
            await this.loadFromFile(file);

            // Fetch label_map.json from segmentation directory if not already populated
            try {
                const mapRes = await fetch(`http://${window.location.hostname}:8000/jobs/${jobId}/segmentation/label_map.json`);
                if (mapRes.ok) {
                    const labelMap = await mapRes.json();
                    if (this.singlePlyLabels) {
                        this.populateSceneGraphForSinglePly(this.singlePlyLabels.uniqueLabels, labelMap);
                    }
                }
            } catch (err) {
                console.warn("Could not fetch segmentation/label_map.json:", err);
            }

            // Automatically turn on semantic colors
            this.setSemanticColorsEnabled(true);
        } catch (e) {
            console.error(e);
            if (statusEl) statusEl.innerText = `Error: ${e.message}`;
        }
    }

    async loadPointCloudForAlignment(jobId) {
        const statusEl = document.getElementById('scene-status');
        if (statusEl) statusEl.innerText = `Loading point cloud for Job ${jobId.slice(0, 8)}...`;
        
        try {
            this.clearScene();
            let url = `http://${window.location.hostname}:8000/download/${jobId}/4`;
            this.alignmentDownloadUrl = `/download/${jobId}/4`;
            let res = await fetch(url);
            if (!res.ok) {
                url = `http://${window.location.hostname}:8000/download/${jobId}/5`;
                this.alignmentDownloadUrl = `/download/${jobId}/5`;
                res = await fetch(url);
            }
            if (!res.ok) throw new Error("Could not download point cloud");
            
            const blob = await res.blob();
            const file = new File([blob], 'labelled_point_cloud.ply');
            await this.loadFromFile(file);
            this.enterAlignmentMode(jobId);
        } catch (e) {
            console.error(e);
            if (statusEl) statusEl.innerText = `Error: ${e.message}`;
        }
    }

    async loadSplatForVcam(jobId, isReload = false) {
        const statusEl = document.getElementById('scene-status');
        if (statusEl) statusEl.innerText = `Loading 3DGS point cloud for Job ${jobId.slice(0, 8)}...`;
        
        try {
            this.clearScene();
            const url = `http://${window.location.hostname}:8000/download/${jobId}/splat`;
            this.alignmentDownloadUrl = `/download/${jobId}/splat`;
            const res = await fetch(url);
            if (!res.ok) throw new Error("Could not download splat point cloud");
            
            const blob = await res.blob();
            const file = new File([blob], 'point_cloud.ply');
            await this.loadFromFile(file);
            if (!isReload) this.enterAlignmentMode(jobId);
        } catch (e) {
            console.error(e);
            if (statusEl) statusEl.innerText = `Error: ${e.message}`;
        }
    }

    showEditingCard(isPipelineMode, jobId) {
        const editingCard = document.getElementById('card-scene-editing');
        const submitBtn = document.getElementById('submit-alignment-btn');
        const applyLocalBtn = document.getElementById('apply-local-btn');
        const exportLocalBtn = document.getElementById('export-local-btn');
        const deleteBtn = document.getElementById('delete-selected-btn');
        const keepBtn = document.getElementById('keep-selected-btn');
        const undoBtn = document.getElementById('undo-delete-btn');
        
        if (editingCard) editingCard.style.display = 'flex';
        
        if (deleteBtn) deleteBtn.style.display = 'block';
        if (keepBtn) keepBtn.style.display = 'block';
        if (undoBtn) undoBtn.style.display = 'block';

        // Hide all save/apply/export buttons initially
        if (submitBtn) submitBtn.style.display = 'none';
        if (applyLocalBtn) applyLocalBtn.style.display = 'none';
        if (exportLocalBtn) exportLocalBtn.style.display = 'none';
        
        // Reset mode to 'none' visually
        const transBtn = document.getElementById('gizmo-translate-btn');
        const rotBtn = document.getElementById('gizmo-rotate-btn');
        const scaleBtn = document.getElementById('gizmo-scale-btn');
        const noneBtn = document.getElementById('gizmo-none-btn');
        if (transBtn) transBtn.classList.remove('active');
        if (rotBtn) rotBtn.classList.remove('active');
        if (scaleBtn) scaleBtn.classList.remove('active');
        if (noneBtn) noneBtn.classList.add('active');
        this.gizmoMode = 'none';
        this.transformControls.detach();
        
        // Hide "Save Edits to Pipeline" if we are in Virtual Camera mode.
        // We know we are in VCam mode if the download url includes 'splat'.
        const isVcamMode = this.alignmentDownloadUrl && this.alignmentDownloadUrl.includes('splat');
        
        if (isPipelineMode) {
            if (submitBtn) {
                if (isVcamMode) {
                    submitBtn.style.display = 'none';
                } else {
                    submitBtn.style.display = 'block';
                    submitBtn.onclick = async () => this.submitPipelineEdits(jobId, submitBtn);
                }
            }
            if (applyLocalBtn) {
                applyLocalBtn.style.display = 'block';
                applyLocalBtn.onclick = async () => this.applyLocalEdits(applyLocalBtn);
            }
            if (exportLocalBtn) {
                exportLocalBtn.style.display = 'block';
                exportLocalBtn.onclick = async () => this.exportLocalEdits(exportLocalBtn);
            }
        } else {
            if (applyLocalBtn) {
                applyLocalBtn.style.display = 'block';
                applyLocalBtn.onclick = async () => this.applyLocalEdits(applyLocalBtn);
            }
            if (exportLocalBtn) {
                exportLocalBtn.style.display = 'block';
                exportLocalBtn.onclick = async () => this.exportLocalEdits(exportLocalBtn);
            }
        }
    }

    async submitPipelineEdits(jobId, submitBtn) {
        const statusEl = document.getElementById('scene-status');
        const splat = Array.from(this.segments.values())[0];
        if (!splat) return;
        
        splat.updateMatrixWorld(true);
        
        // Remove the default 180 deg X rotation (Q) from the matrix before sending.
        // This ensures the backend saves the .ply in its native orientation space,
        // so that when it is reloaded and Q is applied again, it doesn't double-flip.
        const qInv = new THREE.Matrix4().makeRotationX(-Math.PI);
        const matrix = qInv.multiply(splat.matrixWorld).toArray();
        const worldMatrix = splat.matrixWorld.toArray();
        
        if (submitBtn) submitBtn.innerText = 'Submitting...';
        
        try {
            const res = await fetch(`http://${window.location.hostname}:8000/submit-edits`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ 
                    job_id: jobId, 
                    transform_matrix: matrix,
                    world_matrix: worldMatrix,
                    deletions: this.deletedRegions
                })
            });
            
            if (!res.ok) throw new Error("Failed to submit edits");
            
            if (statusEl) statusEl.innerText = "Edits submitted successfully!";
            const editingCard = document.getElementById('card-scene-editing');
            if (editingCard) editingCard.style.display = 'none';
            
            this.transformControls.detach();
            for (const region of this.deletedRegions) {
                if (region.mesh) {
                    this.scene.remove(region.mesh);
                    if (region.mesh.geometry) region.mesh.geometry.dispose();
                }
            }
            this.deletedRegions = []; 
            const vcPanel = document.getElementById('vc-panel');
            if (window.location.hash.includes('?vcam=')) {
                if (statusEl) statusEl.innerText = "Edits saved! Reloading scene...";
                setTimeout(() => {
                    this.loadSplatForVcam(jobId, true);
                    if (statusEl) statusEl.innerText = "Edits saved! Now place Virtual Cameras.";
                    if (vcPanel) vcPanel.style.display = 'block';
                    this.transformControls.detach();
                }, 500);
            } else {
                window.location.hash = `#/pipeline/${jobId}`;
            }
        } catch(e) {
            alert("Error submitting edits: " + e.message);
            if (submitBtn) submitBtn.innerText = 'Save Edits to Pipeline';
        }
    }

    async applyLocalEdits(applyBtn) {
        if (!this.currentLocalFile) {
            alert("No local file loaded to apply edits.");
            return;
        }
        
        const splat = Array.from(this.segments.values())[0];
        if (!splat) return;
        
        splat.updateMatrixWorld(true);
        
        const qInv = new THREE.Matrix4().makeRotationX(-Math.PI);
        const matrix = qInv.multiply(splat.matrixWorld).toArray();
        const worldMatrix = splat.matrixWorld.toArray();
        
        applyBtn.innerText = 'Applying...';
        const statusEl = document.getElementById('scene-status');
        if (statusEl) statusEl.innerText = 'Applying edits on backend...';
        
        try {
            if (this.alignmentJobId) {
                // Pipeline mode iterative edit preview
                const body = {
                    job_id: this.alignmentJobId,
                    transform_matrix: matrix,
                    world_matrix: worldMatrix,
                    deletions: this.deletedRegions,
                    preview: true
                };
                const res = await fetch(`http://${window.location.hostname}:8000/submit-edits`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body)
                });
                if (!res.ok) throw new Error("Failed to preview pipeline edits");
                
                // Re-download the modified pipeline file (bypass browser cache)
                const downloadPath = this.alignmentDownloadUrl || `/download/${this.alignmentJobId}/4`;
                const url = `http://${window.location.hostname}:8000${downloadPath}?t=${Date.now()}`;
                const dRes = await fetch(url, { cache: 'no-store' });
                if (!dRes.ok) throw new Error("Could not re-download point cloud");
                const blob = await dRes.blob();
                const newFile = new File([blob], 'labelled_point_cloud.ply');

                for (const region of this.deletedRegions) {
                    if (region.mesh) {
                        this.scene.remove(region.mesh);
                        if (region.mesh.geometry) region.mesh.geometry.dispose();
                    }
                }
                this.deletedRegions = [];

                await this.loadFromFile(newFile);
                this.enterAlignmentMode(this.alignmentJobId);
                
                applyBtn.innerText = 'Apply & Reload';
                if (statusEl) statusEl.innerText = 'Edits applied successfully.';
                return;
            }

            const formData = new FormData();
            formData.append('file', this.currentLocalFile);
            formData.append('transform_matrix', JSON.stringify(matrix));
            formData.append('world_matrix', JSON.stringify(worldMatrix));
            formData.append('deletions', JSON.stringify(this.deletedRegions));
            
            const res = await fetch(`http://${window.location.hostname}:8000/export-local`, {
                method: 'POST',
                body: formData
            });
            
            if (!res.ok) throw new Error("Failed to apply local edits");
            
            const blob = await res.blob();
            // Create a new File from the returned blob
            const newFile = new File([blob], this.currentLocalFile.name);
            
            // Clean up old state
            applyBtn.innerText = 'Apply & Reload';
            for (const region of this.deletedRegions) {
                if (region.mesh) {
                    this.scene.remove(region.mesh);
                    if (region.mesh.geometry) region.mesh.geometry.dispose();
                }
            }
            this.deletedRegions = [];
            
            if (statusEl) statusEl.innerText = "Edits applied successfully! Reloading...";
            
            // Reload into viewer
            await this.loadFromFile(newFile);
            if (this.alignmentJobId) {
                this.enterAlignmentMode(this.alignmentJobId);
            }
            
        } catch(e) {
            alert("Error applying edits: " + e.message);
            applyBtn.innerText = 'Apply & Reload';
            if (statusEl) statusEl.innerText = "Error applying edits.";
        }
    }

    async exportLocalEdits(exportBtn) {
        if (!this.currentLocalFile) {
            alert("No local file loaded to export.");
            return;
        }
        
        const splat = Array.from(this.segments.values())[0];
        if (!splat) return;
        
        splat.updateMatrixWorld(true);
        
        const qInv = new THREE.Matrix4().makeRotationX(-Math.PI);
        const matrix = qInv.multiply(splat.matrixWorld).toArray();
        const worldMatrix = splat.matrixWorld.toArray();
        
        exportBtn.innerText = 'Exporting...';
        
        const formData = new FormData();
        formData.append('file', this.currentLocalFile);
        formData.append('transform_matrix', JSON.stringify(matrix));
        formData.append('world_matrix', JSON.stringify(worldMatrix));
        formData.append('deletions', JSON.stringify(this.deletedRegions));
        
        try {
            const res = await fetch(`http://${window.location.hostname}:8000/export-local`, {
                method: 'POST',
                body: formData
            });
            
            if (!res.ok) throw new Error("Failed to export local edits");
            
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `edited_${this.currentLocalFile.name}`;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            
            exportBtn.innerText = 'Export Local (.ply)';
            for (const region of this.deletedRegions) {
                if (region.mesh) {
                    this.scene.remove(region.mesh);
                    if (region.mesh.geometry) region.mesh.geometry.dispose();
                }
            }
            this.deletedRegions = [];
            
            const statusEl = document.getElementById('scene-status');
            if (statusEl) statusEl.innerText = "Export successful!";
        } catch(e) {
            alert("Error exporting: " + e.message);
            exportBtn.innerText = 'Export Local (.ply)';
        }
    }

    enterAlignmentMode(jobId) {
        this.alignmentJobId = jobId;
        this.isAligning = true;
        const statusEl = document.getElementById('scene-status');
        if (statusEl) statusEl.innerText = "SCENE EDIT MODE. Align model and draw selections to crop, then click Save Edits.";
        
        const vcPanel = document.getElementById('vc-panel');
        if (vcPanel) vcPanel.style.display = 'none'; // Hide VCam panel while editing
        
        this.showEditingCard(true, jobId);
        
        
        // Auto-select none by default
        const noneBtn = document.getElementById('gizmo-none-btn');
        if (noneBtn) noneBtn.click();
    }

    clearScene() {
        this.deselectObject();
        for (const mesh of this.segments.values()) {
            this.scene.remove(mesh);
            if (mesh.geometry) mesh.geometry.dispose();
            if (mesh.material) {
                if (Array.isArray(mesh.material)) {
                    mesh.material.forEach(m => m.dispose());
                } else {
                    mesh.material.dispose();
                }
            }
            if (mesh.splatRgba) {
                mesh.splatRgba.dispose();
                mesh.splatRgba = null;
            }
            if (typeof mesh.dispose === 'function') {
                mesh.dispose();
            }
        }
        for (const hitbox of this.hitboxes.values()) {
            this.scene.remove(hitbox);
            if (hitbox.geometry) hitbox.geometry.dispose();
            if (hitbox.material) hitbox.material.dispose();
        }
        
        for (const region of this.deletedRegions) {
            if (region.mesh) {
                this.scene.remove(region.mesh);
                if (region.mesh.geometry) region.mesh.geometry.dispose();
            }
        }
        
        this.segments.clear();
        this.hitboxes.clear();
        this.originalPositions.clear();
        this.deletedRegions = [];
        if (this.singlePlyRgbaArray) {
            this.singlePlyRgbaArray.dispose();
            this.singlePlyRgbaArray = null;
        }
        this.singlePlyLabels = null;
        if (this.hiddenLabelIds) this.hiddenLabelIds.clear();
        this.isManifestScene = false;

        const list = document.getElementById('scene-graph-list');
        if (list) list.innerHTML = '';
        const sceneGraphPanel = document.getElementById('scene-graph-panel');
        if (sceneGraphPanel) sceneGraphPanel.style.display = 'none';
        
        this.showBoundaryBox = false;
        const bBtn = document.getElementById('toggle-boundary-btn');
        if (bBtn) {
            bBtn.innerText = 'Boundary Box: OFF';
            bBtn.classList.remove('active');
        }

        window.dispatchEvent(new Event('scene-cleared'));
    }

    // ── Manifest Loading ────────────────────────────────────────────────────
    async loadFromManifest() {
        const statusEl = document.getElementById('scene-status');
        const countEl = document.getElementById('segment-count');

        if (statusEl) statusEl.innerText = "Loading Manifest...";

        try {
            const manifest = await ManifestLoader.load();
            this.isManifestScene = true;
            if (statusEl) statusEl.innerText = `Loaded Scene: ${manifest.scene_id}`;

            for (const segment of manifest.segments) {
                if (manifest.baseUrl) {
                    const url = `${manifest.baseUrl}/${segment.file}`;
                    this.loadSplatSegment(segment, url);
                } else {
                    this.buildDummySegment(segment);
                }
            }
            
            this.populateSceneGraph(manifest);

            if (countEl) countEl.innerText = this.segments.size.toString();
            
            const vrBtn = document.getElementById('enter-vr-btn');
            if (vrBtn) vrBtn.disabled = false;

            const interactionCard = document.getElementById('card-interaction');
            if (interactionCard) interactionCard.style.display = 'flex';
            
            const sceneGraphClose = document.getElementById('scene-graph-close-btn');
            if (sceneGraphClose) {
                sceneGraphClose.onclick = () => { document.getElementById('scene-graph-panel').style.display = 'none'; };
            }

            this.showEditingCard(false, null);
        } catch (e) {
            console.warn("Manifest load skipped:", e.message);
            if (statusEl) statusEl.innerText = "Ready. Please load a local file.";
        }
    }

    populateSceneGraph(manifest) {
        const list = document.getElementById('scene-graph-list');
        if (!list) return;
        
        list.innerHTML = '';
        manifest.segments.forEach(segment => {
            const item = document.createElement('div');
            item.className = 'segment-item';
            
            const leftCol = document.createElement('div');
            leftCol.style.display = 'flex';
            leftCol.style.alignItems = 'center';
            leftCol.style.gap = '8px';
            leftCol.style.cursor = segment.movable ? 'pointer' : 'default';

            const dot = document.createElement('span');
            dot.className = 'segment-color-dot';
            dot.dataset.segmentId = segment.id;
            const segColor = this.getSegmentColor(segment.id);
            const hexStr = `#${segColor.getHexString()}`;
            dot.style.backgroundColor = hexStr;
            if (this.labelsMode) {
                dot.style.boxShadow = `0 0 6px ${hexStr}`;
                dot.style.opacity = '1.0';
                dot.style.transform = 'scale(1.15)';
            } else {
                dot.style.opacity = '0.35';
                dot.style.boxShadow = 'none';
                dot.style.transform = 'scale(1.0)';
            }

            const name = document.createElement('span');
            name.style.color = 'var(--text-main)';
            name.style.fontSize = '0.9rem';
            name.innerText = segment.label || `Segment ${segment.id}`;
            
            leftCol.appendChild(dot);
            leftCol.appendChild(name);

            if (segment.movable) {
                leftCol.onclick = () => {
                    const hitbox = this.hitboxes.get(segment.id);
                    if (hitbox) {
                        this.selectObject(hitbox);
                    }
                };
            }
            
            const eyeBtn = document.createElement('button');
            eyeBtn.className = 'segment-eye-btn';
            eyeBtn.style.background = 'none';
            eyeBtn.style.border = 'none';
            eyeBtn.style.cursor = 'pointer';
            eyeBtn.style.color = 'var(--text-secondary)';
            eyeBtn.style.padding = '2px 4px';
            eyeBtn.style.display = 'flex';
            eyeBtn.style.alignItems = 'center';
            eyeBtn.style.justifyContent = 'center';
            eyeBtn.title = "Hide Object";
            eyeBtn.innerHTML = EYE_OPEN_SVG;
            
            eyeBtn.onclick = (e) => {
                e.stopPropagation();
                const splat = this.segments.get(segment.id);
                const hitbox = this.hitboxes.get(segment.id);

                const isCurrentlyVisible = splat ? splat.visible : true;
                const nextVisible = !isCurrentlyVisible;

                if (splat) splat.visible = nextVisible;
                if (hitbox) {
                    hitbox.userData.objectVisible = nextVisible;
                    hitbox.visible = nextVisible && (this.interactionMode && hitbox.userData.hullVisible !== false);
                    if (hitbox.userData.edgeHelper) {
                        hitbox.userData.edgeHelper.visible = nextVisible && (this.showHulls && hitbox.userData.hullVisible !== false);
                    }
                }

                eyeBtn.innerHTML = nextVisible ? EYE_OPEN_SVG : EYE_CLOSED_SVG;
                eyeBtn.title = nextVisible ? "Hide Object" : "Show Object";
            };
            
            item.appendChild(leftCol);
            item.appendChild(eyeBtn);
            list.appendChild(item);
        });

        const sceneGraphPanel = document.getElementById('scene-graph-panel');
        if (sceneGraphPanel && manifest.segments.length > 0) {
            sceneGraphPanel.style.display = 'block';
        }
    }

    populateSceneGraphForSinglePly(uniqueLabels, labelMap = {}) {
        const list = document.getElementById('scene-graph-list');
        if (!list) return;

        list.innerHTML = '';
        uniqueLabels.forEach(labelId => {
            const item = document.createElement('div');
            item.className = 'segment-item';

            const leftCol = document.createElement('div');
            leftCol.style.display = 'flex';
            leftCol.style.alignItems = 'center';
            leftCol.style.gap = '8px';

            const dot = document.createElement('span');
            dot.className = 'segment-color-dot';
            dot.dataset.segmentId = labelId;
            const segColor = this.getSegmentColor(labelId);
            const hexStr = `#${segColor.getHexString()}`;
            dot.style.backgroundColor = hexStr;
            if (this.labelsMode) {
                dot.style.boxShadow = `0 0 6px ${hexStr}`;
                dot.style.opacity = '1.0';
                dot.style.transform = 'scale(1.15)';
            } else {
                dot.style.opacity = '0.35';
                dot.style.boxShadow = 'none';
                dot.style.transform = 'scale(1.0)';
            }

            const name = document.createElement('span');
            name.style.color = 'var(--text-main)';
            name.style.fontSize = '0.9rem';
            let labelName = labelMap[labelId] || labelMap[String(labelId)];
            if (!labelName) {
                labelName = labelId === 0 ? 'background' : `Segment ${labelId}`;
            }
            name.innerText = labelName;

            leftCol.appendChild(dot);
            leftCol.appendChild(name);

            const eyeBtn = document.createElement('button');
            eyeBtn.className = 'segment-eye-btn';
            eyeBtn.style.background = 'none';
            eyeBtn.style.border = 'none';
            eyeBtn.style.cursor = 'pointer';
            eyeBtn.style.color = 'var(--text-secondary)';
            eyeBtn.style.padding = '2px 4px';
            eyeBtn.style.display = 'flex';
            eyeBtn.style.alignItems = 'center';
            eyeBtn.style.justifyContent = 'center';
            eyeBtn.title = "Hide Object";
            eyeBtn.innerHTML = EYE_OPEN_SVG;

            eyeBtn.onclick = (e) => {
                e.stopPropagation();
                this.toggleSinglePlyLabelVisibility(labelId, eyeBtn);
            };

            item.appendChild(leftCol);
            item.appendChild(eyeBtn);
            list.appendChild(item);
        });

        const sceneGraphPanel = document.getElementById('scene-graph-panel');
        if (sceneGraphPanel && uniqueLabels.length > 0) {
            sceneGraphPanel.style.display = 'block';
        }
    }

    setupSinglePlyLabelShader(splat) {
        if (!splat || !this.singlePlyLabels) return;
        const { numVertices } = this.singlePlyLabels;

        if (this.singlePlyRgbaArray) {
            this.singlePlyRgbaArray.dispose();
            this.singlePlyRgbaArray = null;
        }

        this.singlePlyRgbaArray = new RgbaArray({
            array: new Uint8Array(numVertices * 4),
            count: numVertices
        });

        this.updateSinglePlyRgba(splat);
    }

    updateSinglePlyRgba(splat) {
        if (!splat) {
            splat = this.segments.values().next().value;
        }
        if (!splat || !this.singlePlyLabels || !this.singlePlyRgbaArray) return;

        const { numVertices, labels, origRgba } = this.singlePlyLabels;
        const target = this.singlePlyRgbaArray.array;
        const hasHidden = this.hiddenLabelIds.size > 0;
        const labelsOn = this.labelsMode;

        // If labels are OFF and nothing is hidden, restore full photorealistic rendering (splatRgba = null)
        if (!labelsOn && !hasHidden) {
            if (splat.splatRgba) {
                splat.splatRgba = null;
                if (typeof splat.updateGenerator === 'function') {
                    splat.updateGenerator();
                }
            }
            return;
        }

        const blend = 0.8;
        for (let i = 0; i < numVertices; i++) {
            const off = i * 4;
            const lbl = labels[i];
            const isHidden = this.hiddenLabelIds.has(lbl);

            if (isHidden) {
                target[off + 0] = 0;
                target[off + 1] = 0;
                target[off + 2] = 0;
                target[off + 3] = 0;
            } else if (labelsOn) {
                const origR = origRgba[off + 0];
                const origG = origRgba[off + 1];
                const origB = origRgba[off + 2];
                const origA = origRgba[off + 3];

                const pal = LABEL_PALETTE[Math.abs(lbl) % 256];
                target[off + 0] = Math.round(origR * (1 - blend) + pal[0] * blend);
                target[off + 1] = Math.round(origG * (1 - blend) + pal[1] * blend);
                target[off + 2] = Math.round(origB * (1 - blend) + pal[2] * blend);
                target[off + 3] = origA;
            } else {
                target[off + 0] = origRgba[off + 0];
                target[off + 1] = origRgba[off + 1];
                target[off + 2] = origRgba[off + 2];
                target[off + 3] = origRgba[off + 3];
            }
        }

        this.singlePlyRgbaArray.needsUpdate = true;
        if (this.singlePlyRgbaArray.source) {
            this.singlePlyRgbaArray.source.needsUpdate = true;
        }

        if (splat.splatRgba !== this.singlePlyRgbaArray) {
            splat.splatRgba = this.singlePlyRgbaArray;
        }
        if (typeof splat.updateGenerator === 'function') {
            splat.updateGenerator();
        }
    }

    toggleSinglePlyLabelVisibility(labelId, eyeBtn) {
        if (!this.singlePlyLabels) return;

        const isCurrentlyHidden = this.hiddenLabelIds.has(labelId);
        if (isCurrentlyHidden) {
            this.hiddenLabelIds.delete(labelId);
            eyeBtn.innerHTML = EYE_OPEN_SVG;
            eyeBtn.title = "Hide Object";
        } else {
            this.hiddenLabelIds.add(labelId);
            eyeBtn.innerHTML = EYE_CLOSED_SVG;
            eyeBtn.title = "Show Object";
        }

        this.updateSinglePlyRgba();
    }

    // ── Splat Segment Loading ───────────────────────────────────────────────
    async loadSplatSegment(segment, url) {
        const splat = new SplatMesh({ url: url, raycastable: true });
        splat.quaternion.set(1, 0, 0, 0);

        splat.userData = {
            id: segment.id,
            label: segment.label,
            movable: segment.movable
        };

        this.scene.add(splat);
        this.segments.set(segment.id, splat);

        if (this.labelsMode) {
            this.applySemanticColorToSplat(segment.id, splat);
        }
        
        const color = segment.movable ? 0xef4444 : 0x3b82f6;
        const glbUrl = url.replace(segment.file, segment.collision);
        const loader = new GLTFLoader();

        loader.load(glbUrl, (gltf) => {
            let mesh = null;
            gltf.scene.traverse((child) => {
                if (child.isMesh && !mesh) mesh = child;
            });
            if (!mesh) return;

            const geometry = mesh.geometry;
            // Shift vertices so the mesh origin is at the centroid
            geometry.translate(-segment.centroid[0], -segment.centroid[1], -segment.centroid[2]);

            const material = new THREE.MeshBasicMaterial({ 
                color: color, 
                wireframe: false,
                transparent: true,
                opacity: 0.3,    
                depthWrite: false, 
                visible: this.interactionMode
            });
            const hitbox = new THREE.Mesh(geometry, material);

            // Place the mesh at the flipped centroid and apply the 180 deg X rotation
            hitbox.position.set(segment.centroid[0], -segment.centroid[1], -segment.centroid[2]);
            hitbox.quaternion.set(1, 0, 0, 0);

            hitbox.userData = {
                id: segment.id,
                label: segment.label,
                movable: segment.movable,
                splatRef: splat,
                hullVisible: this.showHulls
            };
            
            // Wireframe edges
            const edges = new THREE.EdgesGeometry(geometry);
            const lineMat = new THREE.LineBasicMaterial({ color: color, opacity: 0.8, transparent: true });
            const line = new THREE.LineSegments(edges, lineMat);
            line.visible = this.interactionMode;
            
            hitbox.userData.edgeHelper = line;
            hitbox.userData.originalColor = color;
            hitbox.add(line);
            
            this.scene.add(hitbox);
            this.hitboxes.set(segment.id, hitbox);

            // Register with physics engine!
            if (this.physicsManager) {
                this.physicsManager.createBodyFromMesh(segment.id, hitbox, segment.movable);
            }

            // Store original positions and rotations for reset
            this.originalPositions.set(segment.id, {
                hitbox: hitbox.position.clone(),
                splat: splat.position.clone(),
                hitboxQuat: hitbox.quaternion.clone(),
                splatQuat: splat.quaternion.clone()
            });
        });
    }

    // ── Dummy Segments (fallback) ───────────────────────────────────────────
    buildDummySegment(segment) {
        const width = segment.bbox.max[0] - segment.bbox.min[0];
        const height = segment.bbox.max[1] - segment.bbox.min[1];
        const depth = segment.bbox.max[2] - segment.bbox.min[2];

        const geometry = new THREE.BoxGeometry(width, height, depth);
        
        const color = segment.movable ? 0xef4444 : 0x3b82f6;
        const material = new THREE.MeshStandardMaterial({ 
            color: color, 
            transparent: true, 
            opacity: 0.8,
            roughness: 0.2,
            metalness: 0.1
        });
        
        const mesh = new THREE.Mesh(geometry, material);
        mesh.position.set(segment.centroid[0], segment.centroid[1], segment.centroid[2]);
        
        const edges = new THREE.EdgesGeometry(geometry);
        const line = new THREE.LineSegments(edges, new THREE.LineBasicMaterial({ color: 0xffffff, opacity: 0.5, transparent: true }));
        mesh.add(line);

        mesh.userData = {
            id: segment.id,
            label: segment.label,
            movable: segment.movable,
            hullVisible: this.showHulls
        };

        this.scene.add(mesh);
        this.segments.set(segment.id, mesh);
    }

    // ── Interaction & Selection ─────────────────────────────────────────────
    setupInteractionToggle() {
        const btn = document.getElementById('toggle-interaction-btn');
        if (!btn) return;
        
        btn.addEventListener('click', () => {
            this.interactionMode = !this.interactionMode;
            btn.innerText = `Interaction: ${this.interactionMode ? 'ON' : 'OFF'}`;
            if (this.interactionMode) {
                btn.classList.add('active');
                const sceneGraphPanel = document.getElementById('scene-graph-panel');
                if (sceneGraphPanel && (this.hitboxes.size > 0 || this.segments.size > 0)) sceneGraphPanel.style.display = 'block';
            } else {
                btn.classList.remove('active');
                if (!this.labelsMode) {
                    const sceneGraphPanel = document.getElementById('scene-graph-panel');
                    if (sceneGraphPanel) sceneGraphPanel.style.display = 'none';
                }
            }
            
            this.updateHullVisibility();

            if (!this.interactionMode) {
                this.deselectObject();
                this.transformControls.detach();
                const modeBtn = document.getElementById('toggle-gizmo-mode-btn');
                if (modeBtn) modeBtn.style.display = 'none';
                const resetObjBtn = document.getElementById('reset-object-btn');
                if (resetObjBtn) resetObjBtn.style.display = 'none';
            }
        });
    }

    setupLabelsToggle() {
        this.labelsMode = false;
        const btn = document.getElementById('toggle-labels-btn');
        if (!btn) return;
        
        btn.addEventListener('click', () => {
            this.setSemanticColorsEnabled(!this.labelsMode);
        });
    }

    setSemanticColorsEnabled(enabled) {
        this.labelsMode = enabled;
        const btn = document.getElementById('toggle-labels-btn');
        if (btn) {
            btn.innerText = `Labels: ${this.labelsMode ? 'ON' : 'OFF'}`;
            if (this.labelsMode) {
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
        }

        const sceneGraphPanel = document.getElementById('scene-graph-panel');
        if (sceneGraphPanel) {
            if (this.segments.size > 0 || this.singlePlyLabels) {
                sceneGraphPanel.style.display = 'block';
            }
        }

        if (this.singlePlyLabels) {
            this.updateSinglePlyRgba();
        } else if (this.isManifestScene || this.segments.size > 1) {
            // Multi-segment manifest mode
            for (const [id, splat] of this.segments.entries()) {
                this.applySemanticColorToSplat(id, splat);
            }
        } else if (this.segments.size === 1) {
            // Single unsegmented PLY: do not turn orange!
            const splat = this.segments.values().next().value;
            if (splat) {
                splat.objectModifier = null;
                if (splat.splatRgba) {
                    splat.splatRgba.dispose();
                    splat.splatRgba = null;
                }
                splat.updateGenerator();
            }
            if (this.labelsMode) {
                const statusEl = document.getElementById('scene-status');
                if (statusEl) statusEl.innerText = "Notice: This PLY does not contain semantic labels.";
            }
        }

        this.updateColorDots();
    }

    getSegmentColor(id) {
        const numericId = typeof id === 'number' ? id : parseInt(id, 10);
        const idx = (isNaN(numericId) || numericId < 0) ? 0 : numericId % 256;
        const pal = LABEL_PALETTE[idx];
        return new THREE.Color(pal[0] / 255, pal[1] / 255, pal[2] / 255);
    }

    applySemanticColorToSplat(id, splat) {
        if (!splat) return;

        if (this.labelsMode) {
            const numericId = typeof id === 'number' ? id : parseInt(id, 10);
            if (numericId === 0 || isNaN(numericId)) {
                // Neutral grey blend for background (label 0), identical to SuperSplat
                const bgMod = dyno.dynoBlock({ gsplat: dyno.Gsplat }, { gsplat: dyno.Gsplat }, ({ gsplat }) => {
                    const rgb = dyno.splitGsplat(gsplat).outputs.rgb;
                    const gray = dyno.dynoConst('vec3', [128 / 255, 128 / 255, 128 / 255]);
                    const blendedRgb = dyno.mix(rgb, gray, dyno.dynoConst('float', 204 / 255));
                    gsplat = dyno.combineGsplat({ gsplat, rgb: blendedRgb });
                    return { gsplat };
                });
                splat.objectModifier = bgMod;
            } else {
                // Vivid semantic label color blended onto original Gaussian rgb at 80%
                const color = this.getSegmentColor(numericId);
                const objMod = dyno.dynoBlock({ gsplat: dyno.Gsplat }, { gsplat: dyno.Gsplat }, ({ gsplat }) => {
                    const rgb = dyno.splitGsplat(gsplat).outputs.rgb;
                    const labelColor = dyno.dynoConst('vec3', [color.r, color.g, color.b]);
                    const blendedRgb = dyno.mix(rgb, labelColor, dyno.dynoConst('float', 204 / 255));
                    gsplat = dyno.combineGsplat({ gsplat, rgb: blendedRgb });
                    return { gsplat };
                });
                splat.objectModifier = objMod;
            }
        } else {
            // Restore photorealistic spherical harmonics & original splat colors
            splat.objectModifier = null;
        }

        if (typeof splat.updateGenerator === 'function') {
            splat.updateGenerator();
        }
        if (typeof splat.updateVersion === 'function') {
            splat.updateVersion();
        }
        if (splat.initialized && typeof splat.initialized.then === 'function') {
            splat.initialized.then(() => {
                if (typeof splat.updateGenerator === 'function') splat.updateGenerator();
                if (typeof splat.updateVersion === 'function') splat.updateVersion();
            });
        }
    }

    updateColorDots() {
        const dots = document.querySelectorAll('.segment-color-dot');
        dots.forEach(dot => {
            const segId = parseInt(dot.dataset.segmentId, 10);
            const segColor = this.getSegmentColor(segId);
            const hexStr = `#${segColor.getHexString()}`;
            if (this.labelsMode) {
                dot.style.opacity = '1.0';
                dot.style.boxShadow = `0 0 6px ${hexStr}`;
                dot.style.transform = 'scale(1.15)';
            } else {
                dot.style.opacity = '0.35';
                dot.style.boxShadow = 'none';
                dot.style.transform = 'scale(1.0)';
            }
        });
    }
    
    setupHullToggle() {
        this.showHulls = false;
        const btn = document.getElementById('toggle-hull-btn');
        if (!btn) return;
        
        btn.addEventListener('click', () => {
            this.showHulls = !this.showHulls;
            btn.innerText = `Hulls: ${this.showHulls ? 'ON' : 'OFF'}`;
            if (this.showHulls) {
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
            
            // Mass update hullVisible states
            for (const hitbox of this.hitboxes.values()) {
                hitbox.userData.hullVisible = this.showHulls;
            }
            
            this.updateHullVisibility();
        });
    }
    
    updateHullVisibility() {
        for (const [id, hitbox] of this.hitboxes.entries()) {
            if (hitbox.userData.edgeHelper) {
                const isHullVisible = hitbox.userData.hullVisible !== false;
                hitbox.userData.edgeHelper.visible = isHullVisible && (id === this.selectedId || this.interactionMode);
                if (id !== this.selectedId) {
                    hitbox.material.visible = this.interactionMode && isHullVisible;
                }
            }
        }
    }

    setupBoundaryToggle() {
        this.showBoundaryBox = false;
        const btn = document.getElementById('toggle-boundary-btn');
        if (!btn) return;

        btn.addEventListener('click', () => {
            this.showBoundaryBox = !this.showBoundaryBox;
            btn.innerText = `Boundary Box: ${this.showBoundaryBox ? 'ON' : 'OFF'}`;
            if (this.showBoundaryBox) {
                btn.classList.add('active');
            } else {
                btn.classList.remove('active');
            }
            this.updateBoundaryVisibility();
        });
    }

    updateBoundaryVisibility() {
        for (const hitbox of this.hitboxes.values()) {
            if (hitbox.userData && hitbox.userData.roomBoundaryMesh) {
                hitbox.userData.roomBoundaryMesh.visible = this.showBoundaryBox;
            } else {
                hitbox.traverse((child) => {
                    if (child.userData && child.userData.isRoomBoundary) {
                        child.visible = this.showBoundaryBox;
                    }
                });
            }
        }
    }

    setupGizmoModeToggle() {
        const transBtn = document.getElementById('gizmo-translate-btn');
        const rotBtn = document.getElementById('gizmo-rotate-btn');
        const scaleBtn = document.getElementById('gizmo-scale-btn');
        const noneBtn = document.getElementById('gizmo-none-btn');
        
        const updateActive = (activeBtn) => {
            [transBtn, rotBtn, scaleBtn, noneBtn].forEach(b => b && b.classList.remove('active'));
            if (activeBtn) activeBtn.classList.add('active');
        };

        const activateMode = (mode, btn) => {
            this.gizmoMode = mode;
            if (mode !== 'none') {
                this.transformControls.setMode(mode);
            }
            updateActive(btn);
            this.attachGizmoToActiveTarget();
        };

        if (transBtn) transBtn.addEventListener('click', () => activateMode('translate', transBtn));
        if (rotBtn) rotBtn.addEventListener('click', () => activateMode('rotate', rotBtn));
        if (scaleBtn) scaleBtn.addEventListener('click', () => activateMode('scale', scaleBtn));
        if (noneBtn) noneBtn.addEventListener('click', () => activateMode('none', noneBtn));
    }

    attachGizmoToActiveTarget() {
        const targetLabel = document.getElementById('transform-target-label');

        if (window.selectedCustomCollider) {
            if (targetLabel) targetLabel.textContent = `(${window.selectedCustomCollider.userData?.label || 'Collider'})`;
            if (this.gizmoMode === 'none') {
                this.gizmoMode = 'translate';
                this.transformControls.setMode('translate');
                document.getElementById('gizmo-translate-btn')?.classList.add('active');
                document.getElementById('gizmo-none-btn')?.classList.remove('active');
            }
            this.transformControls.attach(window.selectedCustomCollider);
            return;
        }

        if (this.gizmoMode === 'none') {
            this.transformControls.detach();
            if (targetLabel) targetLabel.textContent = this.interactionMode ? '(Object)' : '(Scene)';
            return;
        }

        if (this.interactionMode && this.selectedId && this.hitboxes.has(this.selectedId)) {
            const hb = this.hitboxes.get(this.selectedId);
            if (targetLabel) targetLabel.textContent = `(${hb.userData?.label || 'Object'})`;
            this.transformControls.attach(hb);
        } else {
            const splat = Array.from(this.segments.values())[0];
            if (targetLabel) targetLabel.textContent = '(Scene)';
            if (splat) {
                this.transformControls.attach(splat);
            }
        }
    }

    createFrustumMesh(rect, camera, color = 0xff0000) {
        const xMin = rect.xMin * 2 - 1;
        const xMax = rect.xMax * 2 - 1;
        const yMin = -(rect.yMax * 2 - 1);
        const yMax = -(rect.yMin * 2 - 1);

        const pts = [
            new THREE.Vector3(xMin, yMin, -1),
            new THREE.Vector3(xMax, yMin, -1),
            new THREE.Vector3(xMin, yMax, -1),
            new THREE.Vector3(xMax, yMax, -1),
            new THREE.Vector3(xMin, yMin, 1),
            new THREE.Vector3(xMax, yMin, 1),
            new THREE.Vector3(xMin, yMax, 1),
            new THREE.Vector3(xMax, yMax, 1)
        ];

        pts.forEach(p => p.unproject(camera));

        const indices = [
            0, 1, 2,  1, 3, 2, 
            4, 6, 5,  5, 6, 7, 
            0, 4, 1,  1, 4, 5, 
            2, 3, 6,  3, 7, 6, 
            0, 2, 4,  2, 6, 4, 
            1, 5, 3,  3, 5, 7  
        ];

        const positions = new Float32Array(pts.length * 3);
        pts.forEach((p, i) => {
            positions[i*3] = p.x;
            positions[i*3+1] = p.y;
            positions[i*3+2] = p.z;
        });

        const geom = new THREE.BufferGeometry();
        geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
        geom.setIndex(indices);
        geom.computeVertexNormals();

        const mat = new THREE.MeshBasicMaterial({ color: color, transparent: true, opacity: 0.15, side: THREE.DoubleSide, depthWrite: false });
        const mesh = new THREE.Mesh(geom, mat);
        
        const edges = new THREE.EdgesGeometry(geom);
        const lineMat = new THREE.LineBasicMaterial({ color: color, linewidth: 2 });
        const lines = new THREE.LineSegments(edges, lineMat);
        mesh.add(lines);

        return mesh;
    }

    setupRectSelectionToggle() {
        const toggleBtn = document.getElementById('toggle-rect-select-btn');
        const deleteBtn = document.getElementById('delete-selected-btn');
        const keepBtn = document.getElementById('keep-selected-btn');
        const undoBtn = document.getElementById('undo-delete-btn');
        
        if (toggleBtn) {
            toggleBtn.addEventListener('click', () => {
                this.rectSelectMode = !this.rectSelectMode;
                toggleBtn.innerText = this.rectSelectMode ? 'Select: On' : 'Select: Off';
                if (this.rectSelectMode) {
                    toggleBtn.classList.add('active');
                    this.transformControls.enabled = false;
                    this.disableControls();
                } else {
                    toggleBtn.classList.remove('active');
                    this.transformControls.enabled = true;
                    this.enableControls();
                    
                    // Clear the selection box when turning off
                    const svg = document.getElementById('rect-select-svg');
                    const box = document.getElementById('rect-select-box');
                    if (svg && box) {
                        box.style.display = 'none';
                        svg.classList.remove('active');
                    }
                    this.currentRect = null;
                }
            });
        }
        
        if (deleteBtn) {
            deleteBtn.addEventListener('click', () => {
                if (!this.currentRect) return;
                
                const frustumMesh = this.createFrustumMesh(this.currentRect, this.camera);
                this.scene.add(frustumMesh);

                // Store the current camera matrix and rect normalized coordinates
                const camMatrix = this.camera.matrixWorld.toArray();
                const regionObj = {
                    matrix: camMatrix,
                    rect: [
                        this.currentRect.xMin,
                        this.currentRect.yMin,
                        this.currentRect.xMax,
                        this.currentRect.yMax
                    ],
                    projectionMatrix: this.camera.projectionMatrix.toArray(),
                    mesh: frustumMesh
                };
                this.deletedRegions.push(regionObj);
                if (typeof window.pushRendererUndo === 'function') {
                    window.pushRendererUndo({
                        label: 'Delete Region',
                        undo: () => {
                            const idx = this.deletedRegions.indexOf(regionObj);
                            if (idx !== -1) this.deletedRegions.splice(idx, 1);
                            if (regionObj.mesh) {
                                this.scene.remove(regionObj.mesh);
                                if (regionObj.mesh.geometry) regionObj.mesh.geometry.dispose();
                            }
                        }
                    });
                }
                
                // Hide rect
                const svg = document.getElementById('rect-select-svg');
                const box = document.getElementById('rect-select-box');
                if (svg && box) {
                    box.style.display = 'none';
                    svg.classList.remove('active');
                }
                this.currentRect = null;
            });
        }
        
        if (keepBtn) {
            keepBtn.addEventListener('click', () => {
                if (!this.currentRect) return;
                
                const frustumMesh = this.createFrustumMesh(this.currentRect, this.camera, 0x3b82f6); // Blue
                this.scene.add(frustumMesh);

                // Store the current camera matrix and rect normalized coordinates
                const camMatrix = this.camera.matrixWorld.toArray();
                const keepRegionObj = {
                    matrix: camMatrix,
                    rect: [
                        this.currentRect.xMin,
                        this.currentRect.yMin,
                        this.currentRect.xMax,
                        this.currentRect.yMax
                    ],
                    projectionMatrix: this.camera.projectionMatrix.toArray(),
                    mesh: frustumMesh,
                    invert: true
                };
                this.deletedRegions.push(keepRegionObj);
                if (typeof window.pushRendererUndo === 'function') {
                    window.pushRendererUndo({
                        label: 'Keep Region',
                        undo: () => {
                            const idx = this.deletedRegions.indexOf(keepRegionObj);
                            if (idx !== -1) this.deletedRegions.splice(idx, 1);
                            if (keepRegionObj.mesh) {
                                this.scene.remove(keepRegionObj.mesh);
                                if (keepRegionObj.mesh.geometry) keepRegionObj.mesh.geometry.dispose();
                            }
                        }
                    });
                }
                
                // Hide rect
                const svg = document.getElementById('rect-select-svg');
                const box = document.getElementById('rect-select-box');
                if (svg && box) {
                    box.style.display = 'none';
                    svg.classList.remove('active');
                }
                this.currentRect = null;
            });
        }

        if (undoBtn) {
            undoBtn.addEventListener('click', () => {
                if (this.deletedRegions.length === 0) {
                    alert("No deletions to undo.");
                    return;
                }
                const last = this.deletedRegions.pop();
                if (last.mesh) {
                    this.scene.remove(last.mesh);
                }
                alert(`Undid last deletion. (Total regions: ${this.deletedRegions.length})`);
            });
        }
    }

    setupRectSelection() {
        const svg = document.getElementById('rect-select-svg');
        const box = document.getElementById('rect-select-box');
        if (!svg || !box) return;

        let isDragging = false;
        let startX = 0, startY = 0;

        const updateBox = (endX, endY) => {
            const x = Math.min(startX, endX);
            const y = Math.min(startY, endY);
            const w = Math.abs(endX - startX);
            const h = Math.abs(endY - startY);
            box.setAttribute('x', x);
            box.setAttribute('y', y);
            box.setAttribute('width', w);
            box.setAttribute('height', h);
            
            this.currentRect = {
                xMin: x / window.innerWidth,
                yMin: y / window.innerHeight,
                xMax: (x + w) / window.innerWidth,
                yMax: (y + h) / window.innerHeight
            };
        };

        window.addEventListener('pointerdown', (e) => {
            if (!this.rectSelectMode || e.button !== 0) return;
            if (e.target.closest('.app-nav') || e.target.closest('.glass-panel') || e.target.closest('.primary-btn')) return;
            
            isDragging = true;
            startX = e.clientX;
            startY = e.clientY;
            
            svg.classList.add('active');
            box.style.display = 'block';
            updateBox(startX, startY);
        });

        window.addEventListener('pointermove', (e) => {
            if (!isDragging) return;
            updateBox(e.clientX, e.clientY);
        });

        window.addEventListener('pointerup', (e) => {
            if (!isDragging) return;
            isDragging = false;
            svg.classList.remove('active');
        });
    }

    selectObject(hitbox) {
        if (!hitbox.userData.movable) return;
        
        this.deselectObject();
        this.selectedId = hitbox.userData.id;

        if (hitbox.userData.edgeHelper) {
            hitbox.userData.edgeHelper.material.color.setHex(0x22ff44);
            const isHullVisible = hitbox.userData.hullVisible !== false;
            hitbox.userData.edgeHelper.visible = isHullVisible;
            hitbox.material.color.setHex(0x22ff44);
            hitbox.material.visible = isHullVisible;
        }

        // Preserve current gizmoMode across object selections
        if (this.gizmoMode !== 'none') {
            this.transformControls.setMode(this.gizmoMode);
        }

        const resetObjBtn = document.getElementById('reset-object-btn');
        if (resetObjBtn) resetObjBtn.style.display = 'block';

        this.attachGizmoToActiveTarget();

        if (this.physicsManager && window.physicsEnabled) {
            this.physicsManager.setKinematic(this.selectedId, true);
        }
    }

    deselectObject() {
        if (this.selectedId === null) return;

        const hitbox = this.hitboxes.get(this.selectedId);
        if (hitbox) {
            if (hitbox.userData.edgeHelper) {
                hitbox.userData.edgeHelper.material.color.setHex(hitbox.userData.originalColor);
                const isHullVisible = hitbox.userData.hullVisible !== false;
                hitbox.userData.edgeHelper.visible = isHullVisible && this.interactionMode;
                hitbox.material.color.setHex(hitbox.userData.originalColor);
                hitbox.material.visible = false;
            }
        }

        const modeBtn = document.getElementById('toggle-gizmo-mode-btn');
        if (modeBtn) modeBtn.style.display = 'none';

        const resetObjBtn = document.getElementById('reset-object-btn');
        if (resetObjBtn) resetObjBtn.style.display = 'none';

        if (this.physicsManager && this.selectedId !== null && window.physicsEnabled) {
            const hitbox = this.hitboxes.get(this.selectedId);
            if (hitbox) {
                this.physicsManager.updateBodyTransform(this.selectedId, hitbox.position, hitbox.quaternion);
            }
            this.physicsManager.setKinematic(this.selectedId, false);
        }

        this.transformControls.detach();
        this.selectedId = null;
    }

    setupSelection() {
        window.addEventListener('mousedown', (event) => {
            if (!this.interactionMode) return; // Only select if interaction mode is ON
            if (event.target && typeof event.target.closest === 'function' && event.target.closest('#ui-overlay')) return; // Ignore UI clicks
            if (this.transformControls.dragging) return; // Ignore if dragging gizmo
            
            this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
            this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
            this.raycaster.setFromCamera(this.mouse, this.camera);
            
            const allHitboxes = Array.from(this.hitboxes.values());
            const movableHitboxes = allHitboxes.filter(h => h.userData.movable);

            const movableHits = this.raycaster.intersectObjects(movableHitboxes, false);

            if (movableHits.length > 0) {
                const hitbox = movableHits[0].object;
                this.selectObject(hitbox);
            }
            // Do NOT deselect on clicking empty space. Let Escape handle deselect.
        });

        // Escape to deselect
        window.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                this.deselectObject();
            }
        });
    }

    setupGizmoSync() {
        let dragBefore = null;
        let prevScenePos = null;
        let prevSceneQuat = null;
        let prevSceneScale = null;

        // Apply position, rotation, and scale to SplatMesh (or whole scene) when gizmo moves
        this.transformControls.addEventListener('objectChange', () => {
            const attached = this.transformControls.object;
            if (attached && attached.userData?.isCustom && this.physicsManager) {
                this.physicsManager.syncCustomBody(attached.userData.id, attached);
                return;
            }

            if (this.selectedId === null) {
                // Only propagate whole-scene transform when gizmo is attached to the primary scene segment (not VCam markers)
                const primarySeg = this.segments.values().next().value;
                if (attached && attached === primarySeg && prevScenePos && prevSceneQuat && prevSceneScale) {
                    const deltaPos = new THREE.Vector3().subVectors(attached.position, prevScenePos);
                    const deltaQuat = attached.quaternion.clone().multiply(prevSceneQuat.clone().invert());
                    const scaleRatio = new THREE.Vector3(
                        prevSceneScale.x ? attached.scale.x / prevSceneScale.x : 1,
                        prevSceneScale.y ? attached.scale.y / prevSceneScale.y : 1,
                        prevSceneScale.z ? attached.scale.z / prevSceneScale.z : 1
                    );

                    for (const seg of this.segments.values()) {
                        if (seg === attached) continue;
                        seg.position.add(deltaPos);
                        seg.quaternion.premultiply(deltaQuat);
                        seg.scale.multiply(scaleRatio);
                    }
                    for (const hb of this.hitboxes.values()) {
                        hb.position.add(deltaPos);
                        hb.quaternion.premultiply(deltaQuat);
                        hb.scale.multiply(scaleRatio);
                    }

                    prevScenePos.copy(attached.position);
                    prevSceneQuat.copy(attached.quaternion);
                    prevSceneScale.copy(attached.scale);
                }
                return;
            }
            
            const hitbox = this.hitboxes.get(this.selectedId);
            const splat = hitbox?.userData.splatRef;
            const orig = this.originalPositions.get(this.selectedId);
            if (!orig || !splat) return;

            // 1. Rotation delta
            const origQuatInv = orig.hitboxQuat.clone().invert();
            const deltaQuat = hitbox.quaternion.clone().multiply(origQuatInv);
            splat.quaternion.copy(deltaQuat).multiply(orig.splatQuat);

            // 2. Scale sync (clamp >= 0.2 so dragging inward scales down smoothly without vanishing)
            hitbox.scale.set(
                Math.max(0.2, hitbox.scale.x),
                Math.max(0.2, hitbox.scale.y),
                Math.max(0.2, hitbox.scale.z)
            );
            splat.scale.copy(hitbox.scale);

            // 3. Position update (with scaled pivot offset)
            const pivotOffset = new THREE.Vector3().subVectors(orig.splat, orig.hitbox);
            pivotOffset.multiply(hitbox.scale).applyQuaternion(deltaQuat);
            splat.position.copy(hitbox.position).add(pivotOffset);

            // Sync back to physics engine so it doesn't fight the user!
            if (this.physicsManager && window.physicsEnabled) {
                this.physicsManager.updateBodyTransform(this.selectedId, hitbox.position, hitbox.quaternion);
            }
        });

        // Disable camera controls while dragging the gizmo & record Undo snapshot
        this.transformControls.addEventListener('dragging-changed', (event) => {
            const obj = this.transformControls.object;
            if (event.value) {
                this.disableControls();
                if (obj) {
                    if (this.selectedId === null) {
                        prevScenePos = obj.position.clone();
                        prevSceneQuat = obj.quaternion.clone();
                        prevSceneScale = obj.scale.clone();
                    }
                    const splat = obj.userData?.splatRef || null;
                    dragBefore = {
                        obj,
                        pos: obj.position.clone(),
                        quat: obj.quaternion.clone(),
                        scale: obj.scale.clone(),
                        splat,
                        splatPos: splat ? splat.position.clone() : null,
                        splatQuat: splat ? splat.quaternion.clone() : null,
                        splatScale: splat ? splat.scale.clone() : null,
                    };
                }
            } else {
                this.enableControls();
                if (dragBefore && dragBefore.obj === obj && typeof window.pushRendererUndo === 'function') {
                    const moved = !dragBefore.pos.equals(obj.position) ||
                        !dragBefore.quat.equals(obj.quaternion) ||
                        !dragBefore.scale.equals(obj.scale);
                    if (moved) {
                        const snap = dragBefore;
                        window.pushRendererUndo({
                            label: 'Transform',
                            undo: () => {
                                snap.obj.position.copy(snap.pos);
                                snap.obj.quaternion.copy(snap.quat);
                                snap.obj.scale.copy(snap.scale);
                                if (snap.splat) {
                                    snap.splat.position.copy(snap.splatPos);
                                    snap.splat.quaternion.copy(snap.splatQuat);
                                    snap.splat.scale.copy(snap.splatScale);
                                }
                                if (snap.obj.userData?.isCustom && this.physicsManager) {
                                    this.physicsManager.syncCustomBody(snap.obj.userData.id, snap.obj);
                                } else if (snap.obj.userData?.id && this.physicsManager) {
                                    this.physicsManager.updateBodyTransform(snap.obj.userData.id, snap.pos, snap.quat);
                                }
                            }
                        });
                    }
                }
                dragBefore = null;
            }
        });
    }

    syncSplatToHitboxWorld(id, worldPos, worldQuat) {
        const splat = this.segments.get(id);
        const orig = this.originalPositions.get(id);
        if (!splat || !orig) return;

        const origQuatInv = orig.hitboxQuat.clone().invert();
        const deltaQuat = worldQuat.clone().multiply(origQuatInv);
        
        splat.quaternion.copy(deltaQuat).multiply(orig.splatQuat);

        const pivotOffset = new THREE.Vector3().subVectors(orig.splat, orig.hitbox);
        pivotOffset.applyQuaternion(deltaQuat);
        
        splat.position.copy(worldPos).add(pivotOffset);
    }

    syncSplatsToHitboxes() {
        // Runs every frame to strictly tie the visual SplatMeshes to the physical hitboxes
        const worldPos = new THREE.Vector3();
        const worldQuat = new THREE.Quaternion();
        
        for (const [id, hitbox] of this.hitboxes.entries()) {
            hitbox.getWorldPosition(worldPos);
            hitbox.getWorldQuaternion(worldQuat);
            this.syncSplatToHitboxWorld(id, worldPos, worldQuat);
        }
    }

    // ── Reset ───────────────────────────────────────────────────────────────
    resetObject() {
        if (this.selectedId === null) return;
        
        const orig = this.originalPositions.get(this.selectedId);
        const hitbox = this.hitboxes.get(this.selectedId);
        const splat = this.segments.get(this.selectedId);

        if (hitbox && orig) {
            hitbox.position.copy(orig.hitbox);
            hitbox.quaternion.copy(orig.hitboxQuat);
            hitbox.scale.set(1, 1, 1);
        }
        if (splat && orig) {
            splat.position.copy(orig.splat);
            splat.quaternion.copy(orig.splatQuat);
            splat.scale.set(1, 1, 1);
        }
    }

    resetScene() {
        this.deselectObject();

        for (const [id, positions] of this.originalPositions.entries()) {
            const hitbox = this.hitboxes.get(id);
            const splat = this.segments.get(id);

            if (hitbox) {
                hitbox.position.copy(positions.hitbox);
                hitbox.quaternion.copy(positions.hitboxQuat);
                hitbox.scale.set(1, 1, 1);
            }
            if (splat) {
                splat.position.copy(positions.splat);
                splat.quaternion.copy(positions.splatQuat);
                splat.scale.set(1, 1, 1);
            }
        }
        
        if (this.physicsManager && window.physicsEnabled) {
            this.physicsManager.resetAll();
        }
    }

    setupResetButtons() {
        const sceneBtn = document.getElementById('reset-scene-btn');
        if (sceneBtn) sceneBtn.addEventListener('click', () => this.resetScene());

        const objBtn = document.getElementById('reset-object-btn');
        if (objBtn) objBtn.addEventListener('click', () => this.resetObject());
    }

    // ── Raycasting & Tooltip ────────────────────────────────────────────────
    setupRaycasting() {
        window.addEventListener('mousemove', (event) => {
            this.mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
            this.mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;

            this.raycast();
            
            if (this.tooltip && !this.tooltip.classList.contains('hidden')) {
                this.tooltip.style.left = event.clientX + 'px';
                this.tooltip.style.top = event.clientY + 'px';
            }
        });
    }

    raycast() {
        this.raycaster.setFromCamera(this.mouse, this.camera);
        
        const allHitboxes = Array.from(this.hitboxes.values());
        const movableHitboxes = allHitboxes.filter(h => h.userData.movable);
        const staticHitboxes  = allHitboxes.filter(h => !h.userData.movable);

        const dummyMeshes = this.scene.children.filter(
            c => c instanceof THREE.Mesh && !this.hitboxes.has(c.userData?.id)
        );

        let hit = null;

        const movableHits = this.raycaster.intersectObjects(movableHitboxes, false);
        if (movableHits.length > 0) {
            hit = movableHits[0].object;
        } else {
            const fallback = this.raycaster.intersectObjects([...staticHitboxes, ...dummyMeshes], true);
            const validFallback = fallback.filter(item => !item.object.userData?.isRoomBoundary);
            if (validFallback.length > 0) {
                let obj = validFallback[0].object;
                while (obj && !obj.userData.label && obj.parent) obj = obj.parent;
                hit = obj;
            }
        }

        if (hit && hit.userData.label) {
            if (this.tooltip) {
                // If interaction mode is OFF, we probably don't want to show the tooltip either?
                // Actually, the tooltip is fine even if interaction mode is off, but
                // it might be cleaner to hide it. Let's keep it visible so users know what objects are.
                this.tooltip.innerText = hit.userData.label;
                this.tooltip.classList.remove('hidden');
                document.body.style.cursor = 'pointer';
            }
        } else {
            if (this.tooltip) {
                this.tooltip.classList.add('hidden');
                document.body.style.cursor = 'default';
            }
        }
    }

    rotateScene(axis, angle) {
        const axisVec = new THREE.Vector3(
            axis === 'x' ? 1 : 0,
            axis === 'y' ? 1 : 0,
            axis === 'z' ? 1 : 0
        );
        const q = new THREE.Quaternion().setFromAxisAngle(axisVec, angle);
        
        for (const splat of this.segments.values()) {
            splat.position.applyQuaternion(q);
            splat.quaternion.premultiply(q);
        }
        for (const hitbox of this.hitboxes.values()) {
            hitbox.position.applyQuaternion(q);
            hitbox.quaternion.premultiply(q);
        }
        
        if (typeof this.syncSplatsToHitboxes === 'function') {
            this.syncSplatsToHitboxes();
        }
    }

    createCollisionMeshForLocalSplat() {
        if (this.segments.size === 0) return;
        
        const boundingBox = new THREE.Box3();
        for (const splat of this.segments.values()) {
            if (splat.geometry && splat.geometry.computeBoundingBox) {
                splat.geometry.computeBoundingBox();
                boundingBox.union(splat.geometry.boundingBox);
            } else if (splat.boundingBox) {
                boundingBox.union(splat.boundingBox);
            }
        }
        
        const size = new THREE.Vector3(20, 10, 20); // Default fallback
        if (!boundingBox.isEmpty() && boundingBox.max.x !== Infinity) {
            boundingBox.getSize(size);
            size.addScalar(2); 
        }

        const geometry = new THREE.BoxGeometry(size.x, size.y, size.z);
        const material = new THREE.MeshBasicMaterial({ color: 0x00ff00, wireframe: true, visible: false });
        const hitbox = new THREE.Mesh(geometry, material);
        
        if (!boundingBox.isEmpty() && boundingBox.max.x !== Infinity) {
            boundingBox.getCenter(hitbox.position);
        } else {
            hitbox.position.set(0, 0, 0);
        }

        hitbox.userData = { id: 'local_room_' + Date.now(), label: 'background', edgeHelper: null };
        this.hitboxes.set(hitbox.userData.id, hitbox);
        this.scene.add(hitbox);
        if (this.physicsManager) {
            this.physicsManager.addBody(hitbox);
        }
    }

    endAlignmentMode() {
        this.isAligning = false;
        if (this.alignmentAxesHelper) {
            this.scene.remove(this.alignmentAxesHelper);
            this.alignmentAxesHelper = null;
        }
    }

    renderAlignmentGizmo() {
        if (!this.alignmentAxesHelper) {
            this.alignmentAxesHelper = new THREE.AxesHelper(2);
            this.scene.add(this.alignmentAxesHelper);
        }
    }
}
