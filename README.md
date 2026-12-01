# VoteSplat (Virtual Investigation Tool)

A locally running browser-based research workstation for **3D Gaussian Splatting (3DGS) reconstruction**, **open-vocabulary 3D semantic segmentation** (multi-view projection & voting), and **interactive 3D/WebXR scene inspection**.

---

## Key Capabilities

- **5-Phase Modular Pipeline:**
  1. **COLMAP Sparse** — Feature extraction, matching, and camera pose estimation from video or multi-view images.
  2. **COLMAP Dense** *(Optional)* — Dense multi-view stereo reconstruction.
  3. **3DGS Training** — Official 3D Gaussian Splatting training with optional **early stopping on loss stabilization** (`--early_stop`).
  4. **Open-Vocabulary Segmentation** — Auto-discovery or Virtual Camera guided segmentation using **YOLOE / GroundingDINO + SAM HQ + MobileCLIP**, projected into 3D via multi-view voting.
  5. **VR & Scene Export** — Per-segment PLY splitting, Poisson surface / convex hull collision meshing, PCA or manual alignment, and WebXR/Unity/Unreal asset export.
- **3D Workstation Renderer:**
  - Powered by **Three.js + SparkRenderer** and **cannon-es** physics.
  - Semantic class hierarchy, visibility toggles, original vs. semantic label rendering, unified `Move / Rotate / Scale` gizmo (scene or individual objects), rectangular region deletion, global `Undo` (`Ctrl+Z`), and **WebXR** support (with HTTPS certs for Meta Quest).

---

## Repository Structure

```text
Virtual-Investigation-Tool/
├── backend/                 # FastAPI server, job persistence, and pipeline runners
│   ├── main.py              # REST + WebSocket API server (port 8000)
│   ├── vr_exporter.py       # Segment splitting, mesh generation, manifest export
│   └── runners/             # Modular COLMAP, 3DGS, segmentation, and export runners
├── viewer/                  # Vite + Vanilla JS frontend & 3D workstation (port 5173)
│   ├── index.html           # Multi-page workspace (Home, Jobs, Pipeline, Outputs, Renderer)
│   └── src/                 # Page controllers, Three.js SceneBuilder, Physics, WebXR, VCam
├── external/                # Official 3D Gaussian Splatting submodule
├── docs/                    # Architecture and technical reference docs
├── INSTALLATION.md          # Detailed environment and dependency setup
└── setup_env.sh             # Environment bootstrap helper
```

---

## Quick Start

### 1. Clone (with submodules)
```bash
git clone --recursive https://github.com/omkarh20/Virtual-Investigation-Tool.git
cd Virtual-Investigation-Tool
```

### 2. Start the Backend
See [INSTALLATION.md](INSTALLATION.md) for full Python/CUDA/COLMAP setup.
```bash
cd backend
uvicorn main:app --reload --port 8000
```

### 3. Start the Frontend Viewer
```bash
cd viewer
npm install
npm run dev
```
Open `http://localhost:5173` in your browser. *(For **Meta Quest WebXR**, `viewer/server.cert` and `server.key` are used for HTTPS connections.)*

---

## Documentation

- [Installation Guide](INSTALLATION.md) — Python, CUDA, COLMAP, model weights, and Node setup.
- [System Architecture](docs/ARCHITECTURE.md) — Pipeline phases, FastAPI/WebSocket endpoints, and frontend module map.
