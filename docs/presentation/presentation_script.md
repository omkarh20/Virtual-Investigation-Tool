# Simplified Presentation Script: Pipeline Phases

> [!TIP]
> **How to use this script:** This is the simplified version. Use these 2-3 quick bullet points per phase to keep the presentation fast-paced and easy for a general audience to understand.

---

## Phase 1: Data Preparation
* **Capture:** Investigators capture overlapping video or photographs walking around the physical crime scene.
* **Extraction:** Our system automatically extracts high-quality frames and verifies there is enough visual overlap to calculate accurate 3D depth later.

## Phase 2: 3D Reconstruction
* **Camera Tracking (COLMAP):** The system mathematically analyzes the 2D images to figure out exactly where the cameras were located, building a basic structural point cloud.
* **Photorealism (3D Gaussian Splatting):** Instead of using old-school blocky polygons, we use millions of optimized, glowing "blobs" (Gaussians) to render a stunningly photorealistic 3D replica of the scene.

## Phase 3: Semantic Segmentation
* **AI Object Detection (YOLOv8):** We pass our 2D photos through an AI model that perfectly outlines and categorizes objects of interest (like weapons, doors, or furniture).
* **Adding Intelligence:** We project those 2D AI outlines directly into our 3D space. Now, the 3D scene isn't just a picture; it has the intelligence to know exactly what every object is.

## Phase 4: Interaction
* **Web Exploration:** Investigators can seamlessly explore the photorealistic crime scene from angles that were never explicitly photographed right in their browser.
* **Semantic Filtering & VR:** Users can instantly hide walls, highlight specific evidence, or export the entire digital scene to Virtual Reality for immersive walkthroughs by a jury.
