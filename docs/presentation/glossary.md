# Panel Q&A Cheat Sheet: Technical Terms Explained Simply

> [!TIP]
> **How to use this:** The panel might interrupt your presentation to ask, "What exactly do you mean by [Word]?" Keep this cheat sheet handy so you can quickly define these terms without getting bogged down in complex math.

## Terms from 3D Reconstruction

**1. COLMAP (Structure from Motion)**
* **If they ask:** "What is COLMAP?"
* **Your answer:** "It’s an open-source software tool we use. It acts like a camera tracker. It looks at all our photos, finds matching points, and reverse-engineers exactly where the photographer was standing when they took the picture."

**2. Triangulation**
* **If they ask:** "How do you calculate depth from flat photos?"
* **Your answer:** "Using basic triangulation. If I take a picture of an object from the left, and then take a picture from the right, the computer looks at how much the object shifted in the background. Because it knows the distance between the two camera shots, it uses simple geometry to calculate exactly how far away the object is."

**3. Wireframes / Polygons**
* **If they ask:** "Why not just use standard 3D rendering like a video game?"
* **Your answer:** "Standard 3D uses wireframes—which are basically geometric shapes built out of hard, blocky triangles. It’s great for games, but terrible for forensics because it looks fake. We need exact photorealism, which is why we use Splatting."

**4. 3D Gaussian Splatting (3DGS)**
* **If they ask:** "What is Splatting or a Gaussian?"
* **Your answer:** "It’s a brand-new way to render 3D scenes. Instead of using hard triangles, the scene is built out of millions of microscopic 'blobs' (called Gaussians). These blobs have color, transparency, and size. When you blend millions of them together, it perfectly recreates a photorealistic environment."

---

## Terms from Semantic Segmentation

**5. Semantic Segmentation**
* **If they ask:** "What is the difference between object detection and segmentation?"
* **Your answer:** "Object detection just draws a square box around a knife. It’s messy. Segmentation means the AI actually colors in the exact pixel-by-pixel outline of the knife, separating it perfectly from the floor it's resting on."

**6. YOLOv8 (You Only Look Once)**
* **If they ask:** "Why YOLOv8? What does it do?"
* **Your answer:** "YOLO stands for 'You Only Look Once.' It is an industry-leading Artificial Intelligence model. We chose it because it is incredibly fast. It scans the entire image in one single pass and instantly highlights all the evidence, which saves us massive amounts of processing time."

**7. AI / Machine Learning Model**
* **If they ask:** "How does the AI know what a knife is?"
* **Your answer:** "The AI model has been pre-trained on millions of images. It has learned the visual patterns, textures, and edges of hundreds of common objects, so it can recognize them automatically without us having to write specific code for every object."

**8. Projection**
* **If they ask:** "How do you get 2D AI data into a 3D world?"
* **Your answer:** "Through projection. Because COLMAP told us exactly where the camera was, we take the 2D highlighted picture and mathematically project it forward into the 3D space—exactly like shining a stencil through a movie projector onto the 3D blobs."
