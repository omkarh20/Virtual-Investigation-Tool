# VoteSplat — System Architecture

## 1. Pipeline Overview

Each job is stored under `backend/jobs/<job_id>/` with `metadata.json` and `logs.jsonl` for persistence and replay.

| Phase | Runner | Inputs | Outputs |
|-------|--------|--------|---------|
| **1. COLMAP Sparse** | `runners/colmap_sparse.py` (+ `preprocessor.py`) | Video or image archive | `colmap/sparse/`, `images/` |
| **2. COLMAP Dense** *(Optional)* | `runners/colmap_dense.py` | Sparse workspace | Dense point cloud |
| **3. 3DGS Training** | `runners/train_3dgs.py` → `external/gaussian-splatting/train.py` | COLMAP workspace | `point_cloud.ply`, `cameras.json` |
| **4. Segmentation** | `runners/run_segmentation.py` (`seg_normalize`, `seg_masker` / `seg_masker_vcam`, `seg_carver`, `multi_class_carver_fixed`) | `point_cloud.ply`, `cameras.json`, `images/` | `segmentation/labelled_point_cloud.ply`, `label_map.json` |
| **5. VR & Scene Export** | `runners/run_vr_export.py` → `vr_exporter.py` (+ `mesh_utils.py`, `align_utils.py`) | Labelled PLY + `label_map.json` | `vr-assets/manifest.json`, per-object `.ply` & collision `.obj` |

---

## 2. Backend API (`backend/main.py`)

- **Health & Jobs:**
  - `GET /health` — Backend status & version
  - `GET /jobs` — List all saved jobs (with status, `completed_phases`, `updated_at`, `thumbnail`)
  - `GET /jobs/{job_id}`, `GET /jobs/{job_id}/logs`, `GET /jobs/{job_id}/tree`, `GET /jobs/{job_id}/thumbnail`
  - `DELETE /jobs/{job_id}` — Delete job directory and metadata
- **Pipeline Execution:**
  - `POST /upload`, `POST /run-pipeline`, `POST /continue-pipeline`, `POST /cancel-pipeline`
  - `WS /progress/{job_id}` — Real-time step progress, log streaming, pause/completion events
- **Editing, Virtual Cameras & Exports:**
  - `POST /submit-edits`, `POST /export-local`, `POST /submit-vcam`, `POST /segment-view`, `POST /export-vr`
  - `GET /download/{job_id}/splat`, `GET /download/{job_id}/segmentation-zip`, `GET /download/{job_id}/{phase_id}`

---

## 3. Frontend Architecture (`viewer/src/`)

Hash-based SPA (`router.js`) with a persistent workspace sidebar and full-viewport 3D workstation:

- **`HomePage.js` (`#/`):** Action cards, recent jobs table, pipeline overview, live system status.
- **`JobsPage.js` (`#/jobs`):** Searchable/filterable job management table with stage & progress indicators.
- **`PipelinePage.js` (`#/pipeline/:id`):** Grouped pipeline configuration (Full & Advanced modes), live WebSocket progress stepper, elapsed timer, logs, and file tree.
- **`OutputsPage.js` (`#/outputs`):** Output browser for generated PLYs, segmentation ZIPs, engine bundles, and file trees.
- **`main.js` + `SceneBuilder.js` (`#/renderer`):** Three.js + SparkRenderer scene loader, semantic label coloring, unified `Move / Rotate / Scale` `TransformControls`, rectangular region deletion, global `Undo` (`Ctrl+Z`), and `FPSControls`.
- **`PhysicsManager.js`:** `cannon-es` rigid-body physics simulation (static room trimesh + dynamic object probes).
- **`VirtualCameraManager.js`:** Interactive POI marker placement, frustum previews, and multi-view capture/segmentation.
- **`VRSessionManager.js`:** WebXR session and controller interaction for Meta Quest.

