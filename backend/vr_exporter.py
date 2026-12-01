"""
vr_exporter.py — Splits a labeled 3DGS .ply into per-segment .ply files,
generates collision meshes (Poisson surface or convex hull), and writes manifest.json.
"""

import os
import json
import numpy as np
from plyfile import PlyData, PlyElement
import trimesh
try:
    from runners.mesh_utils import extract_poisson_mesh
except ImportError:
    from backend.runners.mesh_utils import extract_poisson_mesh

def process_vr_export(job_id: str, input_ply_path: str, output_dir: str, mesh_mode: str = "poisson"):
    """
    Export a segmented 3DGS point cloud into VR/renderer-ready assets.

    Args:
        job_id: Unique job identifier written into manifest.json.
        input_ply_path: Path to the labeled .ply file.
        output_dir: Destination directory for segment .plys, .glb colliders, and manifest.json.
        mesh_mode: 'poisson' for detailed surface collision meshes, or 'hull' for convex hulls.
    """
    os.makedirs(output_dir, exist_ok=True)
    
    print(f"[VR Export] Reading PLY file: {input_ply_path}")
    plydata = PlyData.read(input_ply_path)
    vertex_data = plydata['vertex'].data

    # Identify the label field
    label_field = None
    for field in vertex_data.dtype.names:
        if field in ['label', 'segment_id', 'segment']:
            label_field = field
            break
            
    if not label_field:
        print("[VR Export] WARNING: No label field found. Using all points as background.")
        # Create a dummy label array of zeros
        labels = np.zeros(len(vertex_data), dtype=np.int32)
    else:
        labels = vertex_data[label_field]

    unique_labels = np.unique(labels)
    print(f"[VR Export] Found labels: {unique_labels}")

    # Try to load label_map.json from the same directory as the PLY (or parent / segmentation folder)
    label_map = {}
    label_map_path = os.path.join(os.path.dirname(input_ply_path), "label_map.json")
    if not os.path.exists(label_map_path):
        parent_candidate = os.path.join(os.path.dirname(input_ply_path), "..", "label_map.json")
        seg_candidate = os.path.join(os.path.dirname(input_ply_path), "segmentation", "label_map.json")
        if os.path.exists(parent_candidate):
            label_map_path = parent_candidate
        elif os.path.exists(seg_candidate):
            label_map_path = seg_candidate

    if os.path.exists(label_map_path):
        try:
            with open(label_map_path, "r") as f:
                label_map = json.load(f)
            print(f"[VR Export] Loaded label map: {label_map}")
        except Exception as e:
            print(f"[VR Export] WARNING: Failed to read label map: {e}")

    manifest = {
        "scene_id": job_id,
        "segments": [],
        "scene_collision": "scene_collision.glb"
    }

    # Generate scene collision for the room
    scene_collision_path = os.path.join(output_dir, "scene_collision.glb")
    bg_mask = (labels == 0)
    has_background = np.sum(bg_mask) > 100

    if mesh_mode == "poisson" and has_background:
        print(f"[VR Export] Reconstructing Poisson surface mesh for room background ({np.sum(bg_mask)} points)...")
        bg_data = vertex_data[bg_mask]
        bg_pts = np.column_stack((bg_data['x'], bg_data['y'], bg_data['z']))

        # Focus Poisson mesh on the interaction ROI around segmented objects so distant floaters do not dilute the octree
        obj_mask = (labels > 0)
        if np.any(obj_mask):
            obj_x = vertex_data['x'][obj_mask]
            obj_y = vertex_data['y'][obj_mask]
            obj_z = vertex_data['z'][obj_mask]
            pad_h = 6.0
            pad_v = 4.0
            roi_mask = (
                (bg_pts[:, 0] >= obj_x.min() - pad_h) & (bg_pts[:, 0] <= obj_x.max() + pad_h) &
                (bg_pts[:, 1] >= obj_y.min() - pad_v) & (bg_pts[:, 1] <= obj_y.max() + pad_v) &
                (bg_pts[:, 2] >= obj_z.min() - pad_h) & (bg_pts[:, 2] <= obj_z.max() + pad_h)
            )
            if np.sum(roi_mask) >= 500:
                target_bg_pts = bg_pts[roi_mask]
                target_bg_data = bg_data[roi_mask]
            else:
                target_bg_pts = bg_pts
                target_bg_data = bg_data
        else:
            target_bg_pts = bg_pts
            target_bg_data = bg_data

        try:
            scene_mesh = extract_poisson_mesh(
                target_bg_pts,
                vertex_data=target_bg_data,
                output_path=scene_collision_path,
                opacity_threshold=0.3,
                depth=8,
                voxel_size=0.03,
                target_triangles=28000,
                is_room=True
            )
            print(f"[VR Export] Room surface mesh created: {len(scene_mesh.vertices)} vertices, {len(scene_mesh.faces)} faces")
        except Exception as e:
            print(f"[VR Export] Room Poisson meshing failed ({e}), falling back to bounding box.")
            all_x = vertex_data['x']
            all_y = vertex_data['y']
            all_z = vertex_data['z']
            scene_min = np.array([all_x.min(), all_y.min(), all_z.min()])
            scene_max = np.array([all_x.max(), all_y.max(), all_z.max()])
            scene_extents = scene_max - scene_min
            scene_centroid = (scene_min + scene_max) / 2.0
            scene_box = trimesh.creation.box(extents=scene_extents)
            scene_box.apply_translation(scene_centroid)
            scene_box.export(scene_collision_path)
    else:
        # Create scene collision bounding box
        all_x = vertex_data['x']
        all_y = vertex_data['y']
        all_z = vertex_data['z']
        scene_min = np.array([all_x.min(), all_y.min(), all_z.min()])
        scene_max = np.array([all_x.max(), all_y.max(), all_z.max()])
        scene_extents = scene_max - scene_min
        scene_centroid = (scene_min + scene_max) / 2.0
        scene_box = trimesh.creation.box(extents=scene_extents)
        scene_box.apply_translation(scene_centroid)
        scene_box.export(scene_collision_path)

    for label_val in unique_labels:
        label_val = int(label_val)
        mask = (labels == label_val)
        segment_data = vertex_data[mask]
        
        is_background = (label_val == 0)
        if is_background:
            label_name = "background"
        else:
            label_name = label_map.get(str(label_val), f"object_{label_val}")
            
        safe_label_name = "".join(x for x in label_name if x.isalnum() or x in "_-").replace(" ", "_")
        
        ply_filename = f"segment_{label_val}_{safe_label_name}.ply"
        glb_filename = f"collision_{label_val}.glb"
        
        ply_path = os.path.join(output_dir, ply_filename)
        glb_path = os.path.join(output_dir, glb_filename)
        
        # 1. Write the split PLY
        print(f"[VR Export] Writing {ply_filename} ({len(segment_data)} points)")
        # Clamp runaway background floater scales to prevent screen-spanning needle spikes
        if is_background:
            segment_data = segment_data.copy()
            max_log_scale = float(np.log(8.0))
            for s_name in ['scale_0', 'scale_1', 'scale_2']:
                if s_name in segment_data.dtype.names:
                    segment_data[s_name] = np.minimum(segment_data[s_name], max_log_scale)

        el = PlyElement.describe(segment_data, 'vertex')
        PlyData([el], text=False).write(ply_path)
        
        # 2. Calculate Bounding Box
        x = segment_data['x']
        y = segment_data['y']
        z = segment_data['z']
        
        # If no points, skip or use zero bbox
        if len(x) == 0:
            continue
            
        bmin = np.array([x.min(), y.min(), z.min()])
        bmax = np.array([x.max(), y.max(), z.max()])
        extents = bmax - bmin
        centroid = (bmin + bmax) / 2.0
        
        # 3. Generate Collision Mesh (Poisson or Convex Hull)
        points = np.column_stack((x, y, z))
        collision_type = "convex_hull"
        
        if is_background:
            if mesh_mode == "poisson" and os.path.exists(scene_collision_path):
                import shutil
                shutil.copy(scene_collision_path, glb_path)
                collision_type = "poisson_trimesh"
            else:
                extents_pad = np.maximum(extents, 0.01)
                collision_mesh = trimesh.creation.box(extents=extents_pad)
                collision_mesh.apply_translation(centroid)
                collision_mesh.export(glb_path)
                collision_type = "box"
        else:
            # Segmented movable objects: fast, tight convex hull for real-time physics
            if len(points) >= 4:
                try:
                    collision_mesh = trimesh.points.PointCloud(points).convex_hull
                    if collision_mesh.is_empty or collision_mesh.volume < 1e-6:
                        raise ValueError("Hull flat or empty")
                    collision_type = "convex_hull"
                except Exception as e:
                    print(f"[VR Export] Hull generation failed for {label_name} ({e}). Falling back to box.")
                    collision_type = "box"
                    extents_pad = np.maximum(extents, 0.01)
                    collision_mesh = trimesh.creation.box(extents=extents_pad)
                    collision_mesh.apply_translation(centroid)
            else:
                collision_type = "box"
                extents_pad = np.maximum(extents, 0.01)
                collision_mesh = trimesh.creation.box(extents=extents_pad)
                collision_mesh.apply_translation(centroid)
                
            collision_mesh.export(glb_path)
        
        # 4. Append to manifest
        manifest["segments"].append({
            "id": label_val,
            "label": label_name,
            "file": ply_filename,
            "collision": glb_filename,
            "collision_type": collision_type,
            "bbox": {
                "min": bmin.tolist(),
                "max": bmax.tolist()
            },
            "centroid": centroid.tolist(),
            "movable": not is_background
        })
        
    # Write manifest
    manifest_path = os.path.join(output_dir, "manifest.json")
    with open(manifest_path, "w") as f:
        json.dump(manifest, f, indent=2)
        
    print(f"[VR Export] Complete! Wrote manifest to {manifest_path}")
    return manifest
