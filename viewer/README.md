# VoteSplat Viewer (Virtual Investigation Tool)

The **VoteSplat Viewer** is a Vite + Vanilla JavaScript Single Page Application (SPA) for configuring 3D Gaussian Splatting (3DGS) pipelines, inspecting segmented 3D scenes, placing Virtual Cameras, running rigid-body physics, and launching WebXR sessions. It uses **Three.js**, **`@sparkjsdev/spark`** (for 3D Gaussian Splat rendering), **`cannon-es`** (for physics), and connects to the FastAPI backend (`backend/main.py`).

---

## Table of Contents
- [Project Architecture](#project-architecture)
- [Key Features](#key-features)
- [File & Code Registry](#file--code-registry)
- [Prerequisites](#prerequisites)
- [Getting Started](#getting-started)
- [How It Works](#how-it-works)

---

## Project Architecture

```mermaid
graph TD
    A[index.html] --> B[main.js]
    B --> C[router.js]
    B --> D[HomePage.js]
    B --> E[JobsPage.js]
    B --> F[PipelinePage.js]
    B --> G[OutputsPage.js]
    B --> H[SceneBuilder.js]
    B --> I[VirtualCameraManager.js]
    B --> J[PhysicsManager.js]
    B --> K[VRSessionManager.js]
    B --> L[FPSControls.js]

    F <--> |WebSockets & REST| M[FastAPI Backend :8000]
    H --> |Loads Splats| N[@sparkjsdev/spark]
```

---

## Key Features

1. **Workspace Dashboard & Job Management (`#/` & `#/jobs`)**:
   - Lists recent and historical jobs with status, stage progress, thumbnails, search/filtering, and deletion.
2. **Pipeline Configuration & Live Monitoring (`#/pipeline/:id`)**:
   - Supports **Full Pipeline** and **Advanced Mode** (start/end phase selection with phase-filtered configuration panels).
   - Supports video files, `.zip` archives, image folders (compressed on the fly with JSZip), or `.ply` files.
   - Configures COLMAP options, 3DGS training (including early stopping on loss stabilization), open-vocabulary segmentation (Auto-Segment or Virtual Camera), and VR/scene export.
   - Real-time step progress, elapsed timer, WebSocket log streaming, and project file explorer.
3. **Interactive 3D Workstation (`#/renderer`)**:
   - Renders 3D Gaussian Splats via `@sparkjsdev/spark`.
   - Semantic class hierarchy, visibility toggles, original vs. semantic label coloring, unified `Move / Rotate / Scale` transform gizmo (for the whole scene or individual objects), rectangular region deletion, and global `Undo` (`Ctrl+Z`).
   - Rigid-body physics simulation (`PhysicsManager.js`) and WebXR support (`VRSessionManager.js`, using `viewer/server.cert` and `server.key` for HTTPS on Meta Quest).
4. **Virtual Camera System**:
   - Place Points of Interest (POIs) and generate camera viewpoints around them.
   - Select individual virtual cameras and adjust them with `Translate` / `Rotate` gizmo controls without transforming the underlying scene.
   - Set per-camera prompts, preview frustums, and submit rendered views directly to the segmentation pipeline.
5. **Outputs Browser (`#/outputs`)**:
   - Browse and download generated PLYs, segmentation ZIPs, VR asset manifests, and job file trees.

---

## File & Code Registry

### Entry Points & Styling
* [`index.html`](./index.html): Main HTML document with the persistent workspace sidebar, page containers, and 3D renderer HUD.
* [`package.json`](./package.json): Lists npm dependencies (`three`, `@sparkjsdev/spark`, `cannon-es`, `jszip`) and Vite scripts.
* [`src/main.js`](./src/main.js): Initializes global controls, page controllers, and lazily sets up Three.js when entering the Renderer.
* [`src/style.css`](./src/style.css): Dark-mode design system, workspace layout, pipeline stepper, and renderer HUD styles.

### Routing & Pages
* [`src/router.js`](./src/router.js): Client-side hash router supporting:
  - `#/`: Home Dashboard
  - `#/jobs`: Job Management Table
  - `#/pipeline/:id`: Pipeline Configuration & Progress Page
  - `#/outputs`: Outputs & Downloads Browser
  - `#/renderer`: Interactive 3D Workstation
* [`src/HomePage.js`](./src/HomePage.js): Home dashboard, quick actions, recent jobs, and backend health status.
* [`src/JobsPage.js`](./src/JobsPage.js): Searchable/filterable job list with stage and progress indicators.
* [`src/PipelinePage.js`](./src/PipelinePage.js): Pipeline configuration (Full & Advanced Mode), file uploads, WebSocket progress/log streaming, and file tree.
* [`src/OutputsPage.js`](./src/OutputsPage.js): Output browser for generated PLYs, segmentation bundles, and job artifacts.

### 3D Scene, Physics, VCam & WebXR
* [`src/ManifestLoader.js`](./src/ManifestLoader.js): Loads scene manifests, segment attributes (centroids, bounding boxes, movable flags), and local/backend assets.
* [`src/SceneBuilder.js`](./src/SceneBuilder.js): Builds the 3D scene, selection hitboxes, semantic label coloring, `TransformControls` integration, rectangular deletion, and undo history.
* [`src/VirtualCameraManager.js`](./src/VirtualCameraManager.js): POI marker placement, camera rig generation, per-camera `Translate`/`Rotate` transform controls, offscreen rendering, and submission to the backend.
* [`src/PhysicsManager.js`](./src/PhysicsManager.js): `cannon-es` rigid-body physics simulation (static room meshes + dynamic object probes).
* [`src/VRSessionManager.js`](./src/VRSessionManager.js): WebXR session management and controller interaction for Meta Quest.
* [`src/FPSControls.js`](./src/FPSControls.js): WASD + drag navigation controls for exploring 3D splat scenes.

---

## Prerequisites

* **Node.js** (v18.0.0 or higher recommended)
* A modern web browser supporting **WebGL2** (and **WebXR** for VR headsets)

---

## Getting Started

### 1. Install Dependencies
```bash
cd viewer
npm install
```

### 2. Start the Development Server
```bash
npm run dev
```
Open **[http://localhost:5173/](http://localhost:5173/)** in your browser.

### 3. Build for Production
```bash
npm run build
```
Compiles assets and packages the app into `viewer/dist/`.

---

## How It Works

### 1. Reconstruction Pipeline UI
Within [`src/PipelinePage.js`](./src/PipelinePage.js), users choose **Full Pipeline** or **Advanced Mode** (starting/stopping at specific phases, with configuration sections filtered to the active phase). Submitting starts a job via `/upload` and `/run-pipeline` (compressing directories with JSZip if needed) and streams live progress over `ws://localhost:8000/progress/{job_id}`.

### 2. Interactive 3D Splat Viewer
Inside [`src/SceneBuilder.js`](./src/SceneBuilder.js), manifest bounding boxes and splat meshes are loaded into Three.js. Users can toggle semantic label colors, transform the whole scene or individual segments with `TransformControls`, delete rectangular regions, and undo edits with `Ctrl+Z`.

### 3. Virtual Camera System
Inside [`src/VirtualCameraManager.js`](./src/VirtualCameraManager.js), users place POI markers in the scene, generate camera viewpoints, fine-tune camera positions/orientations with `Translate` / `Rotate` controls, assign per-camera prompts, and submit the rendered views directly to the segmentation pipeline.
