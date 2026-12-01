"""mesh_utils.py — Open3D Poisson surface reconstruction and trimesh convex-hull collision mesh helpers."""

import os
import math
import numpy as np
import trimesh

try:
    import open3d as o3d
    HAS_OPEN3D = True
except Exception as e:
    HAS_OPEN3D = False
    print(f"[mesh_utils] Open3D not available: {e}. Falling back to convex hulls.")

def compute_gaussian_normals(points, vertex_data, mask=None, is_room=False):
    """
    Computes oriented surface normals for 3D Gaussians from scales and quaternions.
    The normal of a flat Gaussian splat is its shortest principal scaling axis.
    """
    has_scales = all(k in vertex_data.dtype.names for k in ["scale_0", "scale_1", "scale_2"])
    has_quats = all(k in vertex_data.dtype.names for k in ["rot_0", "rot_1", "rot_2", "rot_3"])
    
    if not (has_scales and has_quats):
        return None
        
    s0 = np.array(vertex_data["scale_0"])[mask] if mask is not None else np.array(vertex_data["scale_0"])
    s1 = np.array(vertex_data["scale_1"])[mask] if mask is not None else np.array(vertex_data["scale_1"])
    s2 = np.array(vertex_data["scale_2"])[mask] if mask is not None else np.array(vertex_data["scale_2"])
    
    w = np.array(vertex_data["rot_0"])[mask] if mask is not None else np.array(vertex_data["rot_0"])
    x = np.array(vertex_data["rot_1"])[mask] if mask is not None else np.array(vertex_data["rot_1"])
    y = np.array(vertex_data["rot_2"])[mask] if mask is not None else np.array(vertex_data["rot_2"])
    z = np.array(vertex_data["rot_3"])[mask] if mask is not None else np.array(vertex_data["rot_3"])
    
    # Normalize quaternions
    q_len = np.sqrt(w*w + x*x + y*y + z*z) + 1e-8
    w, x, y, z = w / q_len, x / q_len, y / q_len, z / q_len
    
    # Rotation matrix columns
    r0 = np.vstack([
        1.0 - 2.0 * (y**2 + z**2),
        2.0 * (x * y + w * z),
        2.0 * (x * z - w * y)
    ]).T
    
    r1 = np.vstack([
        2.0 * (x * y - w * z),
        1.0 - 2.0 * (x**2 + z**2),
        2.0 * (y * z + w * x)
    ]).T
    
    r2 = np.vstack([
        2.0 * (x * z + w * y),
        2.0 * (y * z - w * x),
        1.0 - 2.0 * (x**2 + y**2)
    ]).T
    
    # Find shortest scaling axis
    scales = np.vstack([s0, s1, s2]).T
    min_scale_idx = np.argmin(scales, axis=1)
    
    normals = np.zeros_like(points)
    m0 = (min_scale_idx == 0)
    m1 = (min_scale_idx == 1)
    m2 = (min_scale_idx == 2)
    
    normals[m0] = r0[m0]
    normals[m1] = r1[m1]
    normals[m2] = r2[m2]
    
    if is_room:
        # In PCA-aligned space, +Y is UP. Floors and tabletops have normal pointing +Y (upward)
        horiz = np.abs(normals[:, 1]) > 0.25
        normals[horiz & (normals[:, 1] < 0)] *= -1
        
        # For walls, orient inward towards room median
        non_horiz = ~horiz
        if np.any(non_horiz):
            med = np.median(points, axis=0)
            to_med = med - points[non_horiz]
            to_med_len = np.linalg.norm(to_med, axis=1, keepdims=True) + 1e-8
            dot_p = np.sum(normals[non_horiz] * (to_med / to_med_len), axis=1)
            normals[non_horiz][dot_p < 0] *= -1
    else:
        # Orient normals toward object centroid
        centroid = np.mean(points, axis=0)
        to_center = centroid - points
        to_center_len = np.linalg.norm(to_center, axis=1, keepdims=True) + 1e-8
        to_center_norm = to_center / to_center_len
        
        dot_prod = np.sum(normals * to_center_norm, axis=1)
        normals[dot_prod < 0] = -normals[dot_prod < 0]
    
    return normals

def extract_poisson_mesh(
    points: np.ndarray,
    vertex_data=None,
    output_path: str = None,
    opacity_threshold: float = 0.45,
    depth: int = 8,
    voxel_size: float = 0.02,
    target_triangles: int = 80000,
    is_room: bool = True
) -> trimesh.Trimesh:
    """
    Reconstructs a clean 3D triangular surface mesh using Screened Poisson Surface Reconstruction.
    Gracefully falls back to convex hull or bounding box if Open3D is unavailable or points are sparse.
    """
    if len(points) < 4:
        # Trivial box fallback
        bmin = points.min(axis=0) if len(points) > 0 else np.zeros(3)
        bmax = points.max(axis=0) if len(points) > 0 else np.ones(3)
        extents = np.maximum(bmax - bmin, 0.01)
        mesh = trimesh.creation.box(extents=extents)
        mesh.apply_translation((bmin + bmax) / 2.0)
        if output_path:
            mesh.export(output_path)
        return mesh

    # If Open3D is unavailable or points are too few for an octree (< 150), use convex hull
    if not HAS_OPEN3D or len(points) < 150:
        try:
            mesh = trimesh.points.PointCloud(points).convex_hull
            if mesh.is_empty or mesh.volume < 1e-6:
                raise ValueError("Hull flat or empty")
        except Exception:
            bmin = points.min(axis=0)
            bmax = points.max(axis=0)
            extents = np.maximum(bmax - bmin, 0.01)
            mesh = trimesh.creation.box(extents=extents)
            mesh.apply_translation((bmin + bmax) / 2.0)
            
        if output_path:
            mesh.export(output_path)
        return mesh

    # Opacity filtering if vertex_data provided
    pts = points
    mask = None
    if vertex_data is not None:
        op_field = None
        for k in ["opacity", "inv_sigmoid_opacity", "o"]:
            if k in vertex_data.dtype.names:
                op_field = k
                break
        if op_field is not None:
            op = np.array(vertex_data[op_field])
            if op.min() < 0 or op.max() > 1:
                op = 1.0 / (1.0 + np.exp(-op))
            mask = op > opacity_threshold
            if np.sum(mask) >= 150:
                pts = points[mask]
            else:
                mask = None

    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(pts)

    # Compute normals: try covariance normals first, then KDTree estimation
    normals = None
    if vertex_data is not None:
        try:
            normals = compute_gaussian_normals(pts, vertex_data, mask, is_room=is_room)
        except Exception as e:
            print(f"[mesh_utils] Covariance normal calculation failed ({e}), falling back to KDTree.")

    if normals is not None:
        pcd.normals = o3d.utility.Vector3dVector(normals)
    else:
        # Spatial normal estimation
        radius = max(voxel_size * 2.5, 0.05)
        pcd.estimate_normals(search_param=o3d.geometry.KDTreeSearchParamHybrid(radius=radius, max_nn=30))
        pcd.orient_normals_consistent_tangent_plane(k=15)

    # Voxel downsampling for performance and clean octree distribution
    if voxel_size > 0:
        pcd = pcd.voxel_down_sample(voxel_size=voxel_size)

    if len(pcd.points) < 50:
        # Fallback to convex hull if downsampling depleted points
        mesh = trimesh.points.PointCloud(points).convex_hull
        if output_path:
            mesh.export(output_path)
        return mesh

    # Screened Poisson Surface Reconstruction
    try:
        o3d_mesh, densities = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(pcd, depth=depth)
        
        # Trim low-density boundary noise (hollow bubbles in empty air)
        densities = np.asarray(densities)
        if len(densities) > 0:
            density_threshold = np.percentile(densities, 4)
            vertices_to_remove = densities < density_threshold
            o3d_mesh.remove_vertices_by_mask(vertices_to_remove)

        # Simplify mesh for real-time physics and rendering performance
        if len(o3d_mesh.triangles) > target_triangles:
            o3d_mesh = o3d_mesh.simplify_quadric_decimation(target_number_of_triangles=target_triangles)

        # Convert to Trimesh
        verts = np.asarray(o3d_mesh.vertices)
        faces = np.asarray(o3d_mesh.triangles)

        if len(verts) == 0 or len(faces) == 0:
            raise ValueError("Poisson produced empty mesh")

        mesh = trimesh.Trimesh(vertices=verts, faces=faces)
        mesh.fix_normals()
        
    except Exception as e:
        print(f"[mesh_utils] Poisson meshing failed ({e}). Falling back to convex hull.")
        mesh = trimesh.points.PointCloud(points).convex_hull

    if output_path:
        os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
        mesh.export(output_path)

    return mesh

