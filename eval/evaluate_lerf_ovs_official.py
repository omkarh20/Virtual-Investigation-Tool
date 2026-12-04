#!/usr/bin/env python3
"""
Official Reference-Faithful LERF-OVS Benchmark Evaluator
========================================================

Implements the official LERF-OVS open-vocabulary 3D segmentation benchmark
protocol as defined by LangSplat (CVPR 2024), OpenGaussian (NeurIPS 2024),
and DIGS (NeurIPS 2026).

Key Protocol Principles:
1. Every official benchmark class is evaluated independently against its own binary GT mask.
2. No pipe matching or class combination: each GT category is a distinct semantic target.
3. Overlapping GT polygons (e.g. coffee vs coffee mug) do not overwrite each other.
4. Unsegmented or unmapped classes receive 0.0% IoU and are included in the denominator.
5. Evaluates views where the object is present in ground truth.
6. Reports both Class-Macro mIoU (standard literature) and Query-Pooled mIoU (OpenGaussian compute_lerf_iou.py).
7. Reports mAcc@0.25 and mAcc@0.50.
"""

import os
import sys
import json
import math
import hashlib
import argparse
from pathlib import Path
from collections import defaultdict

import numpy as np
import torch
import cv2
from plyfile import PlyData

try:
    from diff_gaussian_rasterization import GaussianRasterizationSettings, GaussianRasterizer
except ImportError:
    print("Error: diff_gaussian_rasterization is not installed.")
    sys.exit(1)


# Official benchmark classes per scene defined by LERF-OVS
OFFICIAL_BENCHMARK_CLASSES = {
    "figurines": [
        "bag",
        "green apple",
        "green toy chair",
        "jake",
        "miffy",
        "old camera",
        "pikachu",
        "pink ice cream",
        "pirate hat",
        "porcelain hand",
        "pumpkin",
        "red apple",
        "red toy chair",
        "rubber duck with buoy",
        "rubber duck with hat",
        "rubics cube",
        "spatula",
        "tesla door handle",
        "toy cat statue",
        "toy elephant",
        "waldo"
    ],
    "ramen": [
        "bowl",
        "chopsticks",
        "corn",
        "egg",
        "glass of water",
        "hand",
        "kamaboko",
        "napkin",
        "nori",
        "onion segments",
        "plate",
        "sake cup",
        "spoon",
        "wavy noodles"
    ],
    "teatime": [
        "apple",
        "bag of cookies",
        "bear nose",
        "coffee",
        "coffee mug",
        "dall-e brand",
        "hooves",
        "paper napkin",
        "plate",
        "sheep",
        "stuffed bear",
        "tea in a glass",
        "three cookies",
        "yellow pouf"
    ],
    "waldo_kitchen": [
        "Stainless steel pots",
        "cabinet",
        "dark cup",
        "frog cup",
        "ketchup",
        "knife",
        "ottolenghi",
        "plastic ladle",
        "plate",
        "pot",
        "pour-over vessel",
        "red cup",
        "refrigerator",
        "sink",
        "spatula",
        "spoon",
        "toaster",
        "yellow desk"
    ]
}


def compute_file_hash(path: str) -> str:
    """Compute SHA-256 hash of a file."""
    if not os.path.isfile(path):
        return "NOT_FOUND"
    hasher = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(65536):
            hasher.update(chunk)
    return hasher.hexdigest()


def getProjectionMatrix(znear, zfar, fovX, fovY):
    """Standard 4x4 OpenGL perspective projection matrix."""
    tanHalfFovY = math.tan(fovY / 2)
    tanHalfFovX = math.tan(fovX / 2)
    top = tanHalfFovY * znear
    bottom = -top
    right = tanHalfFovX * znear
    left = -right
    P = torch.zeros(4, 4)
    z_sign = 1.0
    P[0, 0] = 2.0 * znear / (right - left)
    P[1, 1] = 2.0 * znear / (top - bottom)
    P[0, 2] = (right + left) / (right - left)
    P[1, 2] = (top + bottom) / (top - bottom)
    P[3, 2] = z_sign
    P[2, 2] = z_sign * zfar / (zfar - znear)
    P[2, 3] = -(zfar * znear) / (zfar - znear)
    return P


class CameraInfo:
    """Pinhole camera representation matching 3DGS cameras.json format."""
    def __init__(self, cam_dict):
        self.uid = cam_dict["id"]
        self.image_name = cam_dict["img_name"]
        self.width = cam_dict["width"]
        self.height = cam_dict["height"]
        
        # 3DGS cameras.json stores R as camera-to-world (R_c2w)
        R_c2w = np.array(cam_dict["rotation"])
        C = np.array(cam_dict["position"])
        
        R_w2c = R_c2w.T
        T_w2c = -np.dot(R_w2c, C)
        
        self.R = R_w2c
        self.T = T_w2c
        
        self.fx = cam_dict["fx"]
        self.fy = cam_dict["fy"]
        self.fovx = 2 * math.atan(self.width / (2 * self.fx))
        self.fovy = 2 * math.atan(self.height / (2 * self.fy))
        self.znear = 0.01
        self.zfar = 100.0

        Rt = np.zeros((4, 4), dtype=np.float32)
        Rt[:3, :3] = R_w2c
        Rt[:3, 3] = T_w2c
        Rt[3, 3] = 1.0
        
        self.world_view_transform = torch.tensor(Rt).transpose(0, 1).cuda()
        self.projection_matrix = getProjectionMatrix(self.znear, self.zfar, self.fovx, self.fovy).transpose(0, 1).cuda()
        self.full_proj_transform = (self.world_view_transform.unsqueeze(0).bmm(self.projection_matrix.unsqueeze(0))).squeeze(0)
        self.camera_center = torch.tensor(C, dtype=torch.float32).cuda()


def load_ply(path: str):
    """Load Gaussian Splatting parameters and label property from PLY file."""
    plydata = PlyData.read(path)
    el = plydata.elements[0]
    
    xyz = np.stack((np.asarray(el["x"]),
                    np.asarray(el["y"]),
                    np.asarray(el["z"])), axis=1)
    opacities = np.asarray(el["opacity"])[..., np.newaxis]

    scale_names = sorted([p.name for p in el.properties if p.name.startswith("scale_")],
                         key=lambda x: int(x.split('_')[-1]))
    scales = np.zeros((xyz.shape[0], len(scale_names)))
    for idx, attr in enumerate(scale_names):
        scales[:, idx] = np.asarray(el[attr])

    rot_names = sorted([p.name for p in el.properties if p.name.startswith("rot")],
                       key=lambda x: int(x.split('_')[-1]))
    rots = np.zeros((xyz.shape[0], len(rot_names)))
    for idx, attr in enumerate(rot_names):
        rots[:, idx] = np.asarray(el[attr])

    if "label" in [p.name for p in el.properties]:
        labels = np.asarray(el["label"])
    else:
        print("Warning: 'label' property not found in PLY; initializing all labels to 0.")
        labels = np.zeros(xyz.shape[0], dtype=np.int32)
        
    # Pre-filter Gaussians with activated opacity <= 0.005 to save GPU memory
    opacities_sig = 1.0 / (1.0 + np.exp(-opacities[:, 0]))
    valid_mask = opacities_sig > 0.005
    
    return {
        "xyz": torch.tensor(xyz[valid_mask], dtype=torch.float32).cuda(),
        "opacity": torch.tensor(opacities_sig[valid_mask, np.newaxis], dtype=torch.float32).cuda(),
        "scales": torch.tensor(scales[valid_mask], dtype=torch.float32).cuda(),
        "rots": torch.tensor(rots[valid_mask], dtype=torch.float32).cuda(),
        "labels": torch.tensor(labels[valid_mask], dtype=torch.int32).cuda()
    }


def render_query_silhouette(gs_data, selected_mask, cam):
    """
    Render binary silhouette for selected 3D Gaussians from camera view.
    Returns rendered accumulated opacity as a (H, W) float32 numpy array in [0, 1].
    """
    if not selected_mask.any():
        return np.zeros((cam.height, cam.width), dtype=np.float32)
        
    # Precompute unit color for selected Gaussians
    num_pts = gs_data["xyz"].shape[0]
    colors = torch.zeros((num_pts, 3), dtype=torch.float32).cuda()
    colors[selected_mask, :] = 1.0
    
    # Rasterizer setup
    raster_settings = GaussianRasterizationSettings(
        image_height=cam.height,
        image_width=cam.width,
        tanfovx=math.tan(cam.fovx * 0.5),
        tanfovy=math.tan(cam.fovy * 0.5),
        bg=torch.zeros(3, dtype=torch.float32).cuda(),
        scale_modifier=1.0,
        viewmatrix=cam.world_view_transform,
        projmatrix=cam.full_proj_transform,
        sh_degree=0,
        campos=cam.camera_center,
        prefiltered=False,
        debug=False,
        antialiasing=False
    )
    
    rasterizer = GaussianRasterizer(raster_settings=raster_settings)
    
    with torch.no_grad():
        render_out = rasterizer(
            means3D=gs_data["xyz"],
            means2D=torch.zeros_like(gs_data["xyz"][..., :2], requires_grad=True).cuda(),
            shs=None,
            colors_precomp=colors,
            opacities=gs_data["opacity"],
            scales=torch.exp(gs_data["scales"]),
            rotations=torch.nn.functional.normalize(gs_data["rots"], p=2, dim=-1),
            cov3D_precomp=None
        )
    rendered_image = render_out[0]  # Shape: (3, H, W)
    # Channel 0 represents rendered accumulated opacity of selected points
    silhouette = rendered_image[0].detach().cpu().numpy()
    
    del rasterizer, raster_settings, render_out, rendered_image, colors
    torch.cuda.empty_cache()
    
    return silhouette


def build_gt_binary_mask(frame_data, target_category, height, width):
    """
    Build independent binary ground truth mask for a specific semantic category.
    Multiple instances of the same category are combined via logical OR.
    """
    mask = np.zeros((height, width), dtype=np.uint8)
    found = False
    
    for obj in frame_data.get("objects", []):
        cat = obj.get("category", "")
        # Clean exact matching: ignore leading/trailing whitespace
        if cat.strip().lower() == target_category.strip().lower():
            poly = np.array(obj["segmentation"], dtype=np.int32)
            cv2.fillPoly(mask, [poly], 1)
            found = True
            
    return mask, found


def normalize_class_name(name: str) -> str:
    """Normalize class name for clean exact/key matching."""
    return name.strip().lower().replace("_", " ")


def main():
    parser = argparse.ArgumentParser(
        description="Official Reference-Faithful LERF-OVS Benchmark Evaluator",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter
    )
    parser.add_argument("--segmented_ply", type=str, required=True,
                        help="Path to 3DGS PLY file with semantic 'label' property.")
    parser.add_argument("--label_map", type=str, required=True,
                        help="Path to JSON dictionary mapping label IDs to class names.")
    parser.add_argument("--dataset_dir", type=str, default="/home/cave/Capstone3D/lerf_ovs",
                        help="Path to LERF-OVS dataset root containing 'label/' and scene folders.")
    parser.add_argument("--scene", type=str, required=True,
                        choices=["figurines", "ramen", "teatime", "waldo_kitchen"],
                        help="Target benchmark scene.")
    parser.add_argument("--output_dir", type=str, default=None,
                        help="Directory to save evaluation results and metrics. Defaults to <scene>/official_evaluation.")
    parser.add_argument("--pred_thresh", type=float, default=0.5,
                        help="Threshold to binarize rendered accumulated opacity into prediction mask.")
    parser.add_argument("--save_masks", action="store_true",
                        help="Whether to save binary GT and prediction comparison PNGs.")
    args = parser.parse_args()

    print("=" * 80)
    print(" OFFICIAL LERF-OVS BENCHMARK EVALUATION (REFERENCE PROTOCOL)")
    print("=" * 80)
    print(f"Scene:              {args.scene}")
    print(f"Segmented PLY:      {args.segmented_ply}")
    print(f"Label Map:          {args.label_map}")
    print(f"Dataset Root:       {args.dataset_dir}")
    print(f"Prediction Thresh:  {args.pred_thresh}")
    print("-" * 80)

    # 1. Output directory setup
    if args.output_dir is None:
        args.output_dir = os.path.join(args.dataset_dir, args.scene, "official_evaluation")
    os.makedirs(args.output_dir, exist_ok=True)
    if args.save_masks:
        masks_dir = os.path.join(args.output_dir, "visual_masks")
        os.makedirs(masks_dir, exist_ok=True)

    # 2. Record Input Hashes
    input_hashes = {
        "segmented_ply": compute_file_hash(args.segmented_ply),
        "label_map": compute_file_hash(args.label_map),
        "evaluator_script": compute_file_hash(__file__)
    }
    print(f"PLY SHA-256:        {input_hashes['segmented_ply']}")
    print(f"Label Map SHA-256:  {input_hashes['label_map']}")

    # 3. Load Label Map
    with open(args.label_map, 'r') as f:
        pred_label_map_raw = json.load(f)
        
    # Map normalized predicted class name to label ID
    name_to_pred_id = {}
    for k, v in pred_label_map_raw.items():
        # Do not split pipes: exact normalized string lookup
        norm_v = normalize_class_name(v)
        name_to_pred_id[norm_v] = int(k)
        
    print(f"Loaded {len(name_to_pred_id)} classes from label map: {list(name_to_pred_id.keys())}")

    # 4. Load Segmented PLY
    print("\nLoading 3D Gaussian Splatting model...")
    gs_data = load_ply(args.segmented_ply)
    total_gaussians = gs_data["xyz"].shape[0]
    print(f"Loaded {total_gaussians:,} active Gaussians after opacity pre-filtering.")

    # 5. Load Cameras
    cam_json_path = os.path.join(args.dataset_dir, args.scene, "output", "cameras.json")
    if not os.path.exists(cam_json_path):
        raise FileNotFoundError(f"cameras.json not found at {cam_json_path}")
    input_hashes["cameras_json"] = compute_file_hash(cam_json_path)
    
    with open(cam_json_path, 'r') as f:
        cameras_data = json.load(f)
    cam_dict = {cam["img_name"]: CameraInfo(cam) for cam in cameras_data}
    print(f"Loaded {len(cam_dict)} cameras from cameras.json.")

    # 6. Load Ground Truth Frames
    label_dir = os.path.join(args.dataset_dir, "label", args.scene)
    gt_frame_files = sorted([f for f in os.listdir(label_dir) if f.endswith(".json")])
    if not gt_frame_files:
        raise FileNotFoundError(f"No GT annotation JSON files found in {label_dir}")
        
    gt_frames = []
    for fname in gt_frame_files:
        fpath = os.path.join(label_dir, fname)
        input_hashes[f"gt_{fname}"] = compute_file_hash(fpath)
        with open(fpath, 'r') as f:
            gt_frames.append((fname, json.load(f)))
    print(f"Loaded {len(gt_frames)} GT evaluation frames from {label_dir}.")

    # 7. Official Benchmark Class List
    official_classes = OFFICIAL_BENCHMARK_CLASSES.get(args.scene, [])
    if not official_classes:
        raise ValueError(f"No official benchmark classes defined for scene '{args.scene}'")
    print(f"\nOfficial LERF-OVS benchmark has {len(official_classes)} classes for '{args.scene}':")
    for idx, cname in enumerate(official_classes, 1):
        status = "PREDICTED (ID " + str(name_to_pred_id[normalize_class_name(cname)]) + ")" \
            if normalize_class_name(cname) in name_to_pred_id else "UNPREDICTED (MISSING)"
        print(f"  {idx:2d}. {cname:<25} -> {status}")

    # 8. Evaluation Loop: Independent Query Evaluation
    print("\n" + "=" * 80)
    print(" EXECUTING INDEPENDENT QUERY EVALUATION ACROSS ALL TEST VIEWS")
    print("=" * 80)

    # Per-class accumulator: class_name -> list of per-view IoU for views where class is present
    per_class_ious = {c: [] for c in official_classes}
    # Per-class accumulator for detailed view records
    per_class_view_records = {c: [] for c in official_classes}
    # Query-pooled accumulator (all evaluated (frame, query) pairs)
    all_query_ious = []
    
    # Cache rendered binary prediction masks per view and predicted label ID: (view_name, pid) -> mask
    pred_mask_cache = {}

    for frame_name, frame_data in gt_frames:
        img_name = frame_data["info"]["name"]
        if img_name not in cam_dict:
            print(f"Skipping frame {frame_name} ({img_name}): camera not found.")
            continue
        cam = cam_dict[img_name]

        # Iterate over all official benchmark classes
        for target_class in official_classes:
            # Build independent GT binary mask
            gt_mask, present_in_gt = build_gt_binary_mask(
                frame_data, target_class, cam.height, cam.width
            )
            
            # Literature convention: only evaluate query on frames where object is in GT
            if not present_in_gt:
                continue

            gt_px = int(gt_mask.sum())
            norm_target = normalize_class_name(target_class)
            
            # Check if this class is predicted by the model
            if norm_target in name_to_pred_id:
                pid = name_to_pred_id[norm_target]
                cache_key = (img_name, pid)
                if cache_key not in pred_mask_cache:
                    selected_gaussians = (gs_data["labels"] == pid)
                    silhouette = render_query_silhouette(gs_data, selected_gaussians, cam)
                    pred_binary = (silhouette > args.pred_thresh).astype(np.uint8)
                    pred_mask_cache[cache_key] = pred_binary
                pred_mask = pred_mask_cache[cache_key]
            else:
                # Class not predicted in model: empty prediction
                pred_mask = np.zeros((cam.height, cam.width), dtype=np.uint8)

            pred_px = int(pred_mask.sum())
            intersection = int(np.logical_and(gt_mask, pred_mask).sum())
            union = int(np.logical_or(gt_mask, pred_mask).sum())
            
            iou = (intersection / union) if union > 0 else 0.0
            acc_025 = 1.0 if iou >= 0.25 else 0.0
            acc_050 = 1.0 if iou >= 0.50 else 0.0

            per_class_ious[target_class].append(iou)
            all_query_ious.append(iou)

            record = {
                "frame": frame_name,
                "image_name": img_name,
                "gt_pixels": gt_px,
                "pred_pixels": pred_px,
                "intersection": intersection,
                "union": union,
                "iou": round(iou, 6),
                "acc_025": acc_025,
                "acc_050": acc_050
            }
            per_class_view_records[target_class].append(record)

            if args.save_masks:
                # Save side-by-side or individual mask PNGs
                stem = Path(frame_name).stem
                clean_cls = target_class.replace(" ", "_").replace("/", "_")
                cv2.imwrite(os.path.join(masks_dir, f"{stem}_{clean_cls}_gt.png"), gt_mask * 255)
                cv2.imwrite(os.path.join(masks_dir, f"{stem}_{clean_cls}_pred.png"), pred_mask * 255)

    # 9. Compute Aggregated Metrics
    print("\n" + "=" * 80)
    print(" BENCHMARK RESULTS PER CLASS")
    print("=" * 80)
    print(f"{'Class Name':<26} | {'Views':<5} | {'Mean IoU':<9} | {'Acc@0.25':<8} | {'Acc@0.50':<8} | {'Status'}")
    print("-" * 80)

    class_macro_ious = []
    class_macro_acc025 = []
    class_macro_acc050 = []

    per_class_summary = {}

    for cname in official_classes:
        ious_list = per_class_ious[cname]
        num_views = len(ious_list)
        norm_cname = normalize_class_name(cname)
        is_mapped = norm_cname in name_to_pred_id
        
        if num_views > 0:
            mean_c_iou = float(np.mean(ious_list))
            acc025_c = float(np.mean([1.0 if x >= 0.25 else 0.0 for x in ious_list]))
            acc050_c = float(np.mean([1.0 if x >= 0.50 else 0.0 for x in ious_list]))
        else:
            mean_c_iou = 0.0
            acc025_c = 0.0
            acc050_c = 0.0

        class_macro_ious.append(mean_c_iou)
        class_macro_acc025.append(acc025_c)
        class_macro_acc050.append(acc050_c)

        status_str = f"ID {name_to_pred_id[norm_cname]}" if is_mapped else "UNMAPPED (0.0)"
        print(f"{cname:<26} | {num_views:<5} | {mean_c_iou*100:6.2f}%   | {acc025_c*100:6.2f}%  | {acc050_c*100:6.2f}%  | {status_str}")

        per_class_summary[cname] = {
            "mapped": is_mapped,
            "pred_id": name_to_pred_id.get(norm_cname, None),
            "present_views_count": num_views,
            "per_view_ious": [round(x, 6) for x in ious_list],
            "mean_iou": round(mean_c_iou, 6),
            "acc_025": round(acc025_c, 6),
            "acc_050": round(acc050_c, 6),
            "view_details": per_class_view_records[cname]
        }

    # Summary aggregations
    official_class_count = len(official_classes)
    mapped_classes = [c for c in official_classes if normalize_class_name(c) in name_to_pred_id]
    mapped_class_count = len(mapped_classes)

    # 1. Class-Macro mIoU (All official classes in denominator)
    official_class_macro_miou = float(np.mean(class_macro_ious))
    official_class_macro_acc025 = float(np.mean(class_macro_acc025))
    official_class_macro_acc050 = float(np.mean(class_macro_acc050))

    # 2. Query-Pooled (Micro) Metrics (OpenGaussian compute_lerf_iou.py convention)
    query_pooled_miou = float(np.mean(all_query_ious)) if all_query_ious else 0.0
    query_pooled_acc025 = float((np.array(all_query_ious) >= 0.25).sum() / len(all_query_ious)) if all_query_ious else 0.0
    query_pooled_acc050 = float((np.array(all_query_ious) >= 0.50).sum() / len(all_query_ious)) if all_query_ious else 0.0

    # 3. Mapped-Only Macro Metrics (for comparison with legacy evaluate_miou.py)
    mapped_ious = [per_class_summary[c]["mean_iou"] for c in mapped_classes]
    mapped_macro_miou = float(np.mean(mapped_ious)) if mapped_ious else 0.0

    print("=" * 80)
    print(" SUMMARY METRICS")
    print("=" * 80)
    print(f"Official Class Count:                  {official_class_count}")
    print(f"Mapped Class Count:                    {mapped_class_count} / {official_class_count}")
    print(f"Total Evaluated (Frame, Query) Pairs:  {len(all_query_ious)}")
    print("-" * 80)
    print(f"1. Official Class-Macro mIoU:          {official_class_macro_miou * 100:6.2f}%  (All {official_class_count} classes)")
    print(f"   Class-Macro mAcc@0.25:              {official_class_macro_acc025 * 100:6.2f}%")
    print(f"   Class-Macro mAcc@0.50:              {official_class_macro_acc050 * 100:6.2f}%")
    print("-" * 80)
    print(f"2. Query-Pooled mIoU (Micro):          {query_pooled_miou * 100:6.2f}%  (OpenGaussian ref script)")
    print(f"   Query-Pooled Acc@0.25:              {query_pooled_acc025 * 100:6.2f}%")
    print(f"   Query-Pooled Acc@0.50:              {query_pooled_acc050 * 100:6.2f}%")
    print("-" * 80)
    print(f"3. Mapped-Only Macro mIoU (Diagnostic): {mapped_macro_miou * 100:6.2f}%  ({mapped_class_count} mapped classes only)")
    print("=" * 80)

    # Save comprehensive results to JSON
    final_output = {
        "benchmark_protocol": "LERF-OVS Official Reference Protocol",
        "scene": args.scene,
        "input_files": {
            "segmented_ply": args.segmented_ply,
            "label_map": args.label_map,
            "dataset_dir": args.dataset_dir
        },
        "input_hashes": input_hashes,
        "evaluation_settings": {
            "pred_threshold": args.pred_thresh,
            "opacity_prefilter": 0.005,
            "official_classes_count": official_class_count,
            "mapped_classes_count": mapped_class_count,
            "total_query_instances": len(all_query_ious)
        },
        "metrics": {
            "official_class_macro_miou": round(official_class_macro_miou, 6),
            "official_class_macro_acc025": round(official_class_macro_acc025, 6),
            "official_class_macro_acc050": round(official_class_macro_acc050, 6),
            "query_pooled_miou": round(query_pooled_miou, 6),
            "query_pooled_acc025": round(query_pooled_acc025, 6),
            "query_pooled_acc050": round(query_pooled_acc050, 6),
            "mapped_only_macro_miou": round(mapped_macro_miou, 6)
        },
        "per_class_results": per_class_summary
    }

    results_json_path = os.path.join(args.output_dir, f"{args.scene}_official_benchmark_results.json")
    with open(results_json_path, 'w') as f:
        json.dump(final_output, f, indent=2)
    print(f"\nSaved detailed JSON results to: {results_json_path}")

    # Save text report
    results_txt_path = os.path.join(args.output_dir, f"{args.scene}_official_benchmark_summary.txt")
    with open(results_txt_path, 'w') as f:
        f.write("=" * 80 + "\n")
        f.write(f"OFFICIAL LERF-OVS BENCHMARK RESULTS: {args.scene.upper()}\n")
        f.write("=" * 80 + "\n")
        f.write(f"Official Class-Macro mIoU: {official_class_macro_miou*100:.2f}%\n")
        f.write(f"Class-Macro mAcc@0.25:     {official_class_macro_acc025*100:.2f}%\n")
        f.write(f"Class-Macro mAcc@0.50:     {official_class_macro_acc050*100:.2f}%\n")
        f.write(f"Query-Pooled mIoU:         {query_pooled_miou*100:.2f}%\n")
        f.write(f"Query-Pooled Acc@0.25:     {query_pooled_acc025*100:.2f}%\n")
        f.write(f"Query-Pooled Acc@0.50:     {query_pooled_acc050*100:.2f}%\n")
        f.write(f"Mapped-Only Macro mIoU:    {mapped_macro_miou*100:.2f}%\n")
        f.write("-" * 80 + "\n")
        f.write("Per-Class Macro Metrics:\n")
        for cname in official_classes:
            r = per_class_summary[cname]
            f.write(f"  {cname:<25}: IoU={r['mean_iou']*100:6.2f}%, Acc@0.25={r['acc_025']*100:6.2f}%, Acc@0.50={r['acc_050']*100:6.2f}%\n")
        f.write("=" * 80 + "\n")
    print(f"Saved text summary to:          {results_txt_path}")


if __name__ == "__main__":
    main()

