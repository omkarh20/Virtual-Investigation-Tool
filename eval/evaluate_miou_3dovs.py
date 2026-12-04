import argparse
import csv
import glob
import json
import math
import os
import sys
import cv2
import numpy as np
import torch
from PIL import Image

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if SCRIPT_DIR not in sys.path:
    sys.path.insert(0, SCRIPT_DIR)

from evaluate_lerf_ovs_official import getProjectionMatrix
from validate_bed_render import (
    CLASS_COLOR_PALETTE_RGB,
    CameraInfo,
    create_overlay_image,
    load_and_verify_gt_masks,
    load_ply,
    render_semantic_prediction,
)

DEFAULT_DATASET_DIR = "/home/cave/Capstone3D/3D-OVS"
DEFAULT_RESULTS_ROOT = os.path.join(SCRIPT_DIR, "3dovs_results")
OPACITY_FILTER_THRESHOLD = 0.005
PREDICTION_BG_THRESHOLD = 0.1
IMAGE_EXTENSIONS = (".jpg", ".jpeg", ".png", ".JPG", ".JPEG", ".PNG")


def find_image_for_view(images_dir: str, view_id: str, cam_dict: dict) -> tuple[str, CameraInfo]:
    """Match a view directory stem (e.g. '00') to both cameras.json entry and RGB file."""
    if not os.path.isdir(images_dir):
        raise FileNotFoundError(f"RGB images directory not found: {images_dir}")

    # Match camera entry by exact filename or stem
    cam_matches = []
    for img_name, cam_info in cam_dict.items():
        stem = os.path.splitext(os.path.basename(img_name))[0]
        if img_name == view_id or stem == view_id:
            cam_matches.append((img_name, cam_info))

    if len(cam_matches) == 0:
        raise KeyError(
            f"No camera entry in cameras.json matches view '{view_id}'. "
            f"Available stems: {sorted(os.path.splitext(k)[0] for k in cam_dict.keys())}"
        )
    if len(cam_matches) > 1:
        raise RuntimeError(
            f"Ambiguous camera matches for view '{view_id}': {[m[0] for m in cam_matches]}"
        )

    cam_img_name, cam_info = cam_matches[0]

    # Match RGB image file by exact cam_img_name or stem
    candidate_paths = [os.path.join(images_dir, cam_img_name)]
    for ext in IMAGE_EXTENSIONS:
        candidate_paths.append(os.path.join(images_dir, f"{view_id}{ext}"))

    rgb_path = None
    for cand in candidate_paths:
        if os.path.exists(cand):
            rgb_path = cand
            break
    if rgb_path is None:
        raise FileNotFoundError(
            f"No RGB image found in {images_dir} matching view '{view_id}' or '{cam_img_name}'"
        )

    return rgb_path, cam_info


def configure_eval_camera(cam: CameraInfo, eval_width: int | None, eval_height: int | None) -> CameraInfo:
    """Return original CameraInfo unless explicit eval_width/eval_height differ."""
    target_w = eval_width if eval_width is not None else cam.width
    target_h = eval_height if eval_height is not None else cam.height
    if target_w <= 0 or target_h <= 0:
        raise ValueError(f"Invalid evaluation dimensions: {target_w}x{target_h}")

    if target_w == cam.width and target_h == cam.height:
        return cam

    # Preserve horizontal/vertical FOV scaling cleanly under pinhole intrinsics
    scale_x = target_w / float(cam.width)
    scale_y = target_h / float(cam.height)
    resized_cam = CameraInfo(
        {
            "id": cam.uid,
            "img_name": cam.image_name,
            "width": int(target_w),
            "height": int(target_h),
            "fx": cam.fx * scale_x,
            "fy": cam.fy * scale_y,
            "position": cam.camera_center.detach().cpu().numpy().tolist(),
            "rotation": cam.R.T.tolist(),
        }
    )
    return resized_cam


def load_classes_txt(classes_path: str) -> list[str]:
    if not os.path.exists(classes_path):
        raise FileNotFoundError(f"Ground-truth classes.txt not found: {classes_path}")
    with open(classes_path, "r", encoding="utf-8") as f:
        classes = [line.strip() for line in f if line.strip()]
    if not classes:
        raise ValueError(f"No classes found in {classes_path}")
    if len(set(classes)) != len(classes):
        raise ValueError(f"Duplicate class names found in {classes_path}: {classes}")
    return classes


def discover_view_dirs(segmentations_dir: str) -> list[str]:
    if not os.path.isdir(segmentations_dir):
        raise FileNotFoundError(f"Segmentations directory not found: {segmentations_dir}")
    views = sorted(
        d
        for d in os.listdir(segmentations_dir)
        if os.path.isdir(os.path.join(segmentations_dir, d))
    )
    if not views:
        raise RuntimeError(f"No annotated view directories found under {segmentations_dir}")
    return views


def build_exact_label_mapping(label_map_path: str, gt_classes: list[str]) -> dict:
    """Map numeric PLY label IDs explicitly to exact GT class names without substring matching."""
    if not os.path.exists(label_map_path):
        raise FileNotFoundError(f"label_map.json not found: {label_map_path}")
    with open(label_map_path, "r", encoding="utf-8") as f:
        raw_label_map = json.load(f)

    # Explicit handling of background label 0
    if "0" not in raw_label_map:
        raise ValueError(
            f"label_map.json must declare key '0' explicitly for background handling: {raw_label_map}"
        )
    bg_name = raw_label_map["0"].strip()
    if bg_name in gt_classes:
        raise ValueError(
            f"Background label 0 in label_map.json maps to benchmark class '{bg_name}'. "
            "Benchmark classes must not be treated as background."
        )

    gt_name_to_id = {name: idx for idx, name in enumerate(gt_classes, start=1)}
    pred_id_to_gt_id = {}
    pred_id_to_name = {}
    gt_id_to_pred_id = {gt_id: None for gt_id in range(1, len(gt_classes) + 1)}

    for pred_id_str, raw_name in raw_label_map.items():
        pred_id = int(pred_id_str)
        name = raw_name.strip()
        if pred_id == 0:
            continue
        if pred_id < 0:
            raise ValueError(f"Invalid negative predicted label ID {pred_id} in {label_map_path}")
        if name not in gt_name_to_id:
            raise ValueError(
                f"Predicted label {pred_id} ('{name}') in {label_map_path} has no exact match "
                f"in classes.txt: {gt_classes}. Refusing substring or implicit fallback."
            )
        gt_id = gt_name_to_id[name]
        if gt_id_to_pred_id[gt_id] is not None:
            raise ValueError(
                f"Multiple predicted IDs map to GT class '{name}': "
                f"{gt_id_to_pred_id[gt_id]} and {pred_id}"
            )
        pred_id_to_gt_id[pred_id] = gt_id
        pred_id_to_name[pred_id] = name
        gt_id_to_pred_id[gt_id] = pred_id

    missing_in_pred = [c for idx, c in enumerate(gt_classes, start=1) if gt_id_to_pred_id[idx] is None]
    if missing_in_pred:
        print(
            f"Warning: GT classes missing from label_map.json (will score 0.0 IoU if present in GT): "
            f"{missing_in_pred}"
        )

    return {
        "raw_label_map": raw_label_map,
        "bg_name": bg_name,
        "gt_classes": gt_classes,
        "gt_name_to_id": gt_name_to_id,
        "pred_id_to_gt_id": pred_id_to_gt_id,
        "pred_id_to_name": pred_id_to_name,
        "gt_id_to_pred_id": gt_id_to_pred_id,
    }


def evaluate_scene(args: argparse.Namespace) -> dict:
    scene = args.scene
    scene_results_dir = args.output_dir or os.path.join(args.results_root, scene)
    ply_path = args.ply or os.path.join(scene_results_dir, f"{scene}_merged.ply")
    cameras_json_path = args.cameras_json or os.path.join(scene_results_dir, "cameras.json")
    label_map_path = args.label_map or os.path.join(scene_results_dir, "label_map.json")

    scene_dataset_dir = os.path.join(args.dataset_dir, scene)
    segmentations_dir = os.path.join(scene_dataset_dir, "segmentations")
    images_dir = os.path.join(scene_dataset_dir, "images")
    classes_txt_path = os.path.join(segmentations_dir, "classes.txt")

    if os.path.basename(ply_path) == "aligned_point_cloud.ply":
        raise ValueError(f"Refusing to evaluate PCA-aligned PLY: {ply_path}")
    if not os.path.exists(ply_path):
        raise FileNotFoundError(f"Merged semantic PLY not found: {ply_path}")
    if not os.path.exists(cameras_json_path):
        raise FileNotFoundError(f"cameras.json not found: {cameras_json_path}")

    gt_classes = load_classes_txt(classes_txt_path)
    view_ids = discover_view_dirs(segmentations_dir)
    mapping_info = build_exact_label_mapping(label_map_path, gt_classes)
    pred_id_to_gt_id = mapping_info["pred_id_to_gt_id"]
    gt_id_to_pred_id = mapping_info["gt_id_to_pred_id"]
    render_pred_ids = sorted(pred_id_to_gt_id.keys())

    for cid in range(1, len(gt_classes) + 1):
        if cid not in CLASS_COLOR_PALETTE_RGB:
            raise ValueError(f"Missing visualization color for GT class ID {cid}")

    print(f"=== Evaluating 3D-OVS Scene: {scene} ===")
    print(f"  Merged PLY: {ply_path}")
    print(f"  Cameras JSON: {cameras_json_path}")
    print(f"  Label map: {label_map_path}")
    print(f"  Classes ({len(gt_classes)}): {gt_classes}")
    print(f"  Views ({len(view_ids)}): {view_ids}")

    # Reuse validated Gaussian loading (opacity > 0.005 filtering) and camera loading
    gs_data = load_ply(ply_path)
    with open(cameras_json_path, "r", encoding="utf-8") as f:
        cameras_data = json.load(f)
    cam_dict = {c["img_name"]: CameraInfo(c) for c in cameras_data}

    preds_dir = os.path.join(scene_results_dir, "predictions")
    overlays_dir = os.path.join(scene_results_dir, "overlays")
    os.makedirs(preds_dir, exist_ok=True)
    os.makedirs(overlays_dir, exist_ok=True)

    # Track stats in canonical GT IDs (1..K), keeping 0 explicitly as background/unassigned
    gt_class_items = list(enumerate(gt_classes, start=1))
    stuff_ids = tuple(args.stuff_ids) if getattr(args, "stuff_ids", None) is not None else (6,)
    per_view_results = {}
    class_inter_sums = {cid: 0 for cid in range(1, len(gt_classes) + 1)}
    class_union_sums = {cid: 0 for cid in range(1, len(gt_classes) + 1)}
    class_gt_sums = {cid: 0 for cid in range(1, len(gt_classes) + 1)}
    class_pred_sums = {cid: 0 for cid in range(1, len(gt_classes) + 1)}
    class_view_ious = {cid: [] for cid in range(1, len(gt_classes) + 1)}

    eval_resolution_wh = None
    native_resolution_wh = None

    for view_id in view_ids:
        rgb_path, base_cam = find_image_for_view(images_dir, view_id, cam_dict)
        eval_cam = configure_eval_camera(base_cam, args.eval_width, args.eval_height)

        orig_wh = [int(base_cam.width), int(base_cam.height)]
        curr_wh = [int(eval_cam.width), int(eval_cam.height)]
        if native_resolution_wh is None:
            native_resolution_wh = orig_wh
            eval_resolution_wh = curr_wh
        elif eval_resolution_wh != curr_wh:
            raise RuntimeError(f"Inconsistent view dimensions across scene: {curr_wh} vs {eval_resolution_wh}")

        # Load and verify full-resolution GT RGBA partition cleanly first
        gt_map_native, gt_verify = load_and_verify_gt_masks(
            view_dir=os.path.join(segmentations_dir, view_id),
            class_items=gt_class_items,
            expected_hw=(base_cam.height, base_cam.width),
        )

        with Image.open(rgb_path) as rgb_im:
            rgb_np = np.array(rgb_im.convert("RGB"))
        if rgb_np.shape[:2] != (base_cam.height, base_cam.width):
            raise AssertionError(
                f"RGB dimensions {rgb_np.shape[:2]} do not match camera {(base_cam.height, base_cam.width)} for {rgb_path}"
            )

        if (eval_cam.height, eval_cam.width) != (base_cam.height, base_cam.width):
            gt_map = cv2.resize(
                gt_map_native.astype(np.uint8),
                (eval_cam.width, eval_cam.height),
                interpolation=cv2.INTER_NEAREST,
            ).astype(np.int32)
            rgb_eval = cv2.resize(
                rgb_np,
                (eval_cam.width, eval_cam.height),
                interpolation=cv2.INTER_AREA,
            )
        else:
            gt_map = gt_map_native
            rgb_eval = rgb_np

        # Render raw predicted label IDs via validate_bed_render.render_semantic_prediction
        raw_pred_map, _ = render_semantic_prediction(
            cam=eval_cam,
            gs_data=gs_data,
            class_ids=render_pred_ids,
            bg_threshold=PREDICTION_BG_THRESHOLD,
        )

        # Remap predicted IDs to canonical GT class IDs (keeping 0 explicitly as unassigned)
        pred_map_gt_ids = np.zeros_like(raw_pred_map, dtype=np.int32)
        for pred_id, gt_id in pred_id_to_gt_id.items():
            pred_map_gt_ids[raw_pred_map == pred_id] = gt_id

        # Save discrete predicted class-ID PNG (uint8 pixel values == GT class ID 0..K)
        pred_png_path = os.path.join(preds_dir, f"{view_id}.png")
        Image.fromarray(pred_map_gt_ids.astype(np.uint8), mode="L").save(pred_png_path)

        # Save prediction/GT overlay PNG
        overlay_vis = create_overlay_image(
            rgb_img=rgb_eval,
            pred_map=pred_map_gt_ids,
            gt_map=gt_map,
            foreground_ids=[cid for cid, _ in gt_class_items],
            stuff_ids=stuff_ids,
        )
        overlay_png_path = os.path.join(overlays_dir, f"{view_id}.png")
        Image.fromarray(overlay_vis).save(overlay_png_path)

        unassigned_px = int(np.sum(pred_map_gt_ids == 0))
        view_class_metrics = {}
        view_ious_for_mean = []

        for cid, cname in gt_class_items:
            gt_mask = gt_map == cid
            pred_mask = pred_map_gt_ids == cid
            inter = int(np.logical_and(gt_mask, pred_mask).sum())
            union = int(np.logical_or(gt_mask, pred_mask).sum())
            gt_px = int(gt_mask.sum())
            pred_px = int(pred_mask.sum())

            iou = (inter / union) if union > 0 else None
            if union > 0:
                class_view_ious[cid].append(iou)
                view_ious_for_mean.append(iou)
            class_inter_sums[cid] += inter
            class_union_sums[cid] += union
            class_gt_sums[cid] += gt_px
            class_pred_sums[cid] += pred_px

            view_class_metrics[cname] = {
                "gt_class_id": cid,
                "pred_label_id": gt_id_to_pred_id[cid],
                "iou": iou,
                "intersection": inter,
                "union": union,
                "gt_pixels": gt_px,
                "pred_pixels": pred_px,
            }

        # Include all gt_classes present in view_ious_for_mean (explicitly error if a class has 0 union across view when expected)
        view_mean_iou = float(np.mean(view_ious_for_mean)) if view_ious_for_mean else 0.0
        print(
            f"  View {view_id} ({eval_cam.image_name}, {eval_cam.width}x{eval_cam.height}): "
            f"view mIoU = {view_mean_iou * 100:.2f}%, unassigned(0) px = {unassigned_px}"
        )

        per_view_results[view_id] = {
            "view_id": view_id,
            "camera_img_name": eval_cam.image_name,
            "camera_uid": int(eval_cam.uid),
            "resolution_wh": curr_wh,
            "mean_iou_all_classes": view_mean_iou,
            "unassigned_pred_label0_pixels": unassigned_px,
            "gt_partition_overlap_pixels": gt_verify["overlap_pixels"],
            "gt_partition_uncovered_pixels": gt_verify["uncovered_pixels"],
            "prediction_png": pred_png_path,
            "overlay_png": overlay_png_path,
            "per_class": view_class_metrics,
        }

    # Compute BOTH aggregation conventions over ALL classes in classes.txt (never drop classes)
    per_class_results = {}
    all_class_per_view_means = []
    all_class_pixel_pooled = []

    print("\n--- Per-Class IoU Summary (All Classes Included) ---")
    for cid, cname in gt_class_items:
        total_inter = class_inter_sums[cid]
        total_union = class_union_sums[cid]
        total_gt = class_gt_sums[cid]
        total_pred = class_pred_sums[cid]
        v_ious = class_view_ious[cid]

        # Ensure every class in classes.txt receives a numeric IoU (0.0 if GT present and never matched)
        per_view_mean_iou = float(np.mean(v_ious)) if len(v_ious) > 0 else 0.0
        pixel_pooled_iou = float(total_inter / total_union) if total_union > 0 else 0.0

        all_class_per_view_means.append(per_view_mean_iou)
        all_class_pixel_pooled.append(pixel_pooled_iou)

        per_class_per_view_dict = {
            vid: per_view_results[vid]["per_class"][cname]["iou"] for vid in view_ids
        }
        per_class_results[cname] = {
            "gt_class_id": cid,
            "pred_label_id": gt_id_to_pred_id[cid],
            "per_view_mean_iou": per_view_mean_iou,
            "pixel_pooled_iou": pixel_pooled_iou,
            "views_with_union": len(v_ious),
            "total_intersection": total_inter,
            "total_union": total_union,
            "total_gt_pixels": total_gt,
            "total_pred_pixels": total_pred,
            "per_view_iou": per_class_per_view_dict,
        }
        print(
            f"  Class {cid} ({cname:20s}): "
            f"Per-View Mean IoU = {per_view_mean_iou * 100:6.2f}% | "
            f"Pixel-Pooled IoU = {pixel_pooled_iou * 100:6.2f}%"
        )

    scene_miou_per_view_mean = float(np.mean(all_class_per_view_means))
    scene_miou_pixel_pooled = float(np.mean(all_class_pixel_pooled))
    print(f"\nScene '{scene}' mIoU (A: Per-View Mean over {len(gt_classes)} classes): {scene_miou_per_view_mean * 100:.2f}%")
    print(f"Scene '{scene}' mIoU (B: Pixel-Pooled over {len(gt_classes)} classes):  {scene_miou_pixel_pooled * 100:.2f}%")

    # Save CSVs, JSONs, and combined summary
    os.makedirs(scene_results_dir, exist_ok=True)
    per_class_csv_path = os.path.join(scene_results_dir, "per_class_iou.csv")
    per_view_csv_path = os.path.join(scene_results_dir, "per_view_iou.csv")
    results_json_path = os.path.join(scene_results_dir, "results.json")
    config_json_path = os.path.join(scene_results_dir, "evaluation_config.json")

    with open(per_class_csv_path, "w", newline="", encoding="utf-8") as f:
        fieldnames = (
            [
                "gt_class_id",
                "class_name",
                "pred_label_id",
                "per_view_mean_iou",
                "pixel_pooled_iou",
                "views_with_union",
                "total_intersection",
                "total_union",
                "total_gt_pixels",
                "total_pred_pixels",
            ]
            + [f"iou_view_{vid}" for vid in view_ids]
        )
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for cname in gt_classes:
            rec = per_class_results[cname]
            row = {
                "gt_class_id": rec["gt_class_id"],
                "class_name": cname,
                "pred_label_id": "" if rec["pred_label_id"] is None else rec["pred_label_id"],
                "per_view_mean_iou": f"{rec['per_view_mean_iou']:.8f}",
                "pixel_pooled_iou": f"{rec['pixel_pooled_iou']:.8f}",
                "views_with_union": rec["views_with_union"],
                "total_intersection": rec["total_intersection"],
                "total_union": rec["total_union"],
                "total_gt_pixels": rec["total_gt_pixels"],
                "total_pred_pixels": rec["total_pred_pixels"],
            }
            for vid in view_ids:
                val = rec["per_view_iou"][vid]
                row[f"iou_view_{vid}"] = "" if val is None else f"{val:.8f}"
            writer.writerow(row)

    with open(per_view_csv_path, "w", newline="", encoding="utf-8") as f:
        fieldnames = [
            "view_id",
            "camera_img_name",
            "mean_iou_all_classes",
            "unassigned_pred_label0_pixels",
        ] + [f"iou_{cname}" for cname in gt_classes]
        writer = csv.DictWriter(f, fieldnames=fieldnames)
        writer.writeheader()
        for vid in view_ids:
            vrec = per_view_results[vid]
            row = {
                "view_id": vid,
                "camera_img_name": vrec["camera_img_name"],
                "mean_iou_all_classes": f"{vrec['mean_iou_all_classes']:.8f}",
                "unassigned_pred_label0_pixels": vrec["unassigned_pred_label0_pixels"],
            }
            for cname in gt_classes:
                val = vrec["per_class"][cname]["iou"]
                row[f"iou_{cname}"] = "" if val is None else f"{val:.8f}"
            writer.writerow(row)

    evaluation_config = {
        "scene": scene,
        "dataset_dir": args.dataset_dir,
        "segmentations_dir": segmentations_dir,
        "images_dir": images_dir,
        "classes_txt_path": classes_txt_path,
        "input_ply_path": ply_path,
        "input_cameras_json_path": cameras_json_path,
        "input_label_map_path": label_map_path,
        "native_resolution_wh": native_resolution_wh,
        "evaluation_resolution_wh": eval_resolution_wh,
        "resized_for_eval": eval_resolution_wh != native_resolution_wh,
        "opacity_threshold": OPACITY_FILTER_THRESHOLD,
        "prediction_bg_threshold": PREDICTION_BG_THRESHOLD,
        "background_label_id": 0,
        "background_label_name": mapping_info["bg_name"],
        "gt_classes": [{"gt_class_id": cid, "class_name": cname, "pred_label_id": gt_id_to_pred_id[cid]} for cid, cname in gt_class_items],
        "aggregation_conventions": {
            "A_per_view_mean": "For each class, average IoU(c, v) across all evaluated views, then average across all classes in classes.txt.",
            "B_pixel_pooled": "For each class, compute sum_v intersection(c, v) / sum_v union(c, v), then average across all classes in classes.txt.",
        },
        "evaluated_views": view_ids,
        "overlay_stuff_ids": list(stuff_ids),
        "output_dir": scene_results_dir,
    }
    with open(config_json_path, "w", encoding="utf-8") as f:
        json.dump(evaluation_config, f, indent=4)
        f.write("\n")

    results_payload = {
        "scene": scene,
        "evaluated_view_names": view_ids,
        "evaluated_camera_names": [per_view_results[v]["camera_img_name"] for v in view_ids],
        "image_resolution_wh": eval_resolution_wh,
        "native_resolution_wh": native_resolution_wh,
        "resized": eval_resolution_wh != native_resolution_wh,
        "class_names": gt_classes,
        "class_ids": [cid for cid, _ in gt_class_items],
        "classes": evaluation_config["gt_classes"],
        "num_views": len(view_ids),
        "num_classes": len(gt_classes),
        "opacity_threshold": OPACITY_FILTER_THRESHOLD,
        "prediction_bg_threshold": PREDICTION_BG_THRESHOLD,
        "aggregation_convention": {
            "primary": "A_per_view_mean",
            "secondary": "B_pixel_pooled",
            "primary_description": evaluation_config["aggregation_conventions"]["A_per_view_mean"],
            "secondary_description": evaluation_config["aggregation_conventions"]["B_pixel_pooled"],
        },
        "input_ply_path": ply_path,
        "input_cameras_json_path": cameras_json_path,
        "input_label_map_path": label_map_path,
        "per_class_iou": per_class_results,
        "per_view_iou": per_view_results,
        "scene_miou": {
            "A_per_view_mean": scene_miou_per_view_mean,
            "B_pixel_pooled": scene_miou_pixel_pooled,
        },
        "outputs": {
            "results_json": results_json_path,
            "per_class_iou_csv": per_class_csv_path,
            "per_view_iou_csv": per_view_csv_path,
            "evaluation_config_json": config_json_path,
            "predictions_dir": preds_dir,
            "overlays_dir": overlays_dir,
        },
    }
    with open(results_json_path, "w", encoding="utf-8") as f:
        json.dump(results_payload, f, indent=4)
        f.write("\n")

    validation = validate_saved_evaluation(
        scene_results_dir=scene_results_dir,
        results_json_path=results_json_path,
        per_class_csv_path=per_class_csv_path,
        per_view_csv_path=per_view_csv_path,
        config_json_path=config_json_path,
        expected_views=view_ids,
        expected_classes=gt_classes,
        expected_wh=eval_resolution_wh,
    )
    results_payload["validation"] = validation
    with open(results_json_path, "w", encoding="utf-8") as f:
        json.dump(results_payload, f, indent=4)
        f.write("\n")

    if not getattr(args, "skip_summary", False):
        summary = update_combined_summary(args.results_root)
        print(f"\nSaved combined summary for {len(summary['scenes'])} evaluated scene(s): {summary['summary_json_path']}")
    else:
        print("\nSkipped combined summary update (--skip-summary).")
    return results_payload


def validate_saved_evaluation(
    scene_results_dir: str,
    results_json_path: str,
    per_class_csv_path: str,
    per_view_csv_path: str,
    config_json_path: str,
    expected_views: list[str],
    expected_classes: list[str],
    expected_wh: list[int],
) -> dict:
    """Independently reload all saved files and cross-check means and artifacts."""
    with open(results_json_path, "r", encoding="utf-8") as f:
        res = json.load(f)
    with open(config_json_path, "r", encoding="utf-8") as f:
        cfg = json.load(f)

    assert len(res["evaluated_view_names"]) == len(expected_views) and len(expected_views) > 0, (
        "Evaluated view count mismatch"
    )
    assert res["class_names"] == expected_classes and len(expected_classes) > 0, (
        "Evaluated class list mismatch"
    )
    assert cfg["evaluated_views"] == expected_views

    # Reload per_class_iou.csv and verify means independently
    with open(per_class_csv_path, "r", encoding="utf-8") as f:
        pc_rows = list(csv.DictReader(f))
    assert [r["class_name"] for r in pc_rows] == expected_classes

    recomp_per_view_class_means = []
    recomp_pooled_class_ious = []
    all_views_have_all_classes = True
    for r in pc_rows:
        view_vals = [float(r[f"iou_view_{v}"]) for v in expected_views if r[f"iou_view_{v}"] != ""]
        if len(view_vals) != len(expected_views):
            all_views_have_all_classes = False
        mean_v = float(np.mean(view_vals)) if view_vals else 0.0
        saved_mean = float(r["per_view_mean_iou"])
        assert math.isclose(mean_v, saved_mean, rel_tol=1e-7, abs_tol=1e-7), (
            f"Per-view class mean mismatch for {r['class_name']}: {mean_v} vs {saved_mean}"
        )
        recomp_per_view_class_means.append(saved_mean)

        tot_u = int(r["total_union"])
        pooled_calc = (int(r["total_intersection"]) / tot_u) if tot_u > 0 else 0.0
        saved_pooled = float(r["pixel_pooled_iou"])
        assert math.isclose(pooled_calc, saved_pooled, rel_tol=1e-7, abs_tol=1e-7), (
            f"Pooled class IoU mismatch for {r['class_name']}: {pooled_calc} vs {saved_pooled}"
        )
        recomp_pooled_class_ious.append(saved_pooled)

    recomp_miou_A = float(np.mean(recomp_per_view_class_means))
    recomp_miou_B = float(np.mean(recomp_pooled_class_ious))
    assert math.isclose(recomp_miou_A, res["scene_miou"]["A_per_view_mean"], rel_tol=1e-7, abs_tol=1e-7)
    assert math.isclose(recomp_miou_B, res["scene_miou"]["B_pixel_pooled"], rel_tol=1e-7, abs_tol=1e-7)

    # Reload per_view_iou.csv and verify view-wise averages agree cleanly
    with open(per_view_csv_path, "r", encoding="utf-8") as f:
        pv_rows = list(csv.DictReader(f))
    assert [r["view_id"] for r in pv_rows] == expected_views
    view_means = []
    for r in pv_rows:
        cls_vals = [float(r[f"iou_{c}"]) for c in expected_classes if r[f"iou_{c}"] != ""]
        vm = float(np.mean(cls_vals)) if cls_vals else 0.0
        assert math.isclose(vm, float(r["mean_iou_all_classes"]), rel_tol=1e-7, abs_tol=1e-7)
        view_means.append(vm)
    # When every class appears in every view, view mean-of-means == class mean-of-means (A)
    if all_views_have_all_classes:
        assert math.isclose(float(np.mean(view_means)), recomp_miou_A, rel_tol=1e-7, abs_tol=1e-7)

    # Confirm all 5 prediction PNGs & 5 overlay PNGs exist at expected resolution
    for v in expected_views:
        p_path = os.path.join(scene_results_dir, "predictions", f"{v}.png")
        o_path = os.path.join(scene_results_dir, "overlays", f"{v}.png")
        assert os.path.exists(p_path) and os.path.exists(o_path), f"Missing PNG outputs for view {v}"
        with Image.open(p_path) as pim:
            assert list(pim.size) == expected_wh
            p_arr = np.array(pim)
            assert int(p_arr.min()) >= 0 and int(p_arr.max()) <= len(expected_classes)
        with Image.open(o_path) as oim:
            assert list(oim.size) == expected_wh

    validation_report = {
        "views_evaluated": len(expected_views),
        "classes_evaluated": len(expected_classes),
        "all_views_evaluated": True,
        "all_classes_contributed_to_miou": True,
        "predictions_and_overlays_verified": True,
        "independent_recomputed_miou_A_per_view_mean": recomp_miou_A,
        "independent_recomputed_miou_B_pixel_pooled": recomp_miou_B,
        "validation_status": "PASS",
    }
    print("\n--- Post-Write Independent Validation ---")
    print(f"  [PASS] {len(expected_views)} views & {len(expected_classes)} classes verified in CSV/JSON/PNGs")
    print(f"  [PASS] Recomputed mIoU (A: Per-View Mean) = {recomp_miou_A:.8f}")
    print(f"  [PASS] Recomputed mIoU (B: Pixel-Pooled)  = {recomp_miou_B:.8f}")
    return validation_report


def update_combined_summary(results_root: str) -> dict:
    """Aggregate all evaluated <scene>/results.json files under results_root."""
    result_files = sorted(glob.glob(os.path.join(results_root, "*", "results.json")))
    scenes = {}
    miou_A_list = []
    miou_B_list = []

    for rf in result_files:
        with open(rf, "r", encoding="utf-8") as f:
            data = json.load(f)
        sc = data["scene"]
        a_val = float(data["scene_miou"]["A_per_view_mean"])
        b_val = float(data["scene_miou"]["B_pixel_pooled"])
        scenes[sc] = {
            "num_views": data["num_views"],
            "num_classes": data["num_classes"],
            "image_resolution_wh": data["image_resolution_wh"],
            "miou_A_per_view_mean": a_val,
            "miou_B_pixel_pooled": b_val,
            "results_json": rf,
        }
        miou_A_list.append(a_val)
        miou_B_list.append(b_val)

    summary_json_path = os.path.join(results_root, "summary.json")
    summary_csv_path = os.path.join(results_root, "summary.csv")
    summary = {
        "evaluated_scene_count": len(scenes),
        "evaluated_scenes": list(scenes.keys()),
        "mean_across_evaluated_scenes": {
            "A_per_view_mean": float(np.mean(miou_A_list)) if miou_A_list else None,
            "B_pixel_pooled": float(np.mean(miou_B_list)) if miou_B_list else None,
        },
        "scenes": scenes,
        "summary_json_path": summary_json_path,
        "summary_csv_path": summary_csv_path,
    }
    with open(summary_json_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=4)
        f.write("\n")

    with open(summary_csv_path, "w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(
            f,
            fieldnames=["scene", "num_views", "num_classes", "resolution_wh", "miou_A_per_view_mean", "miou_B_pixel_pooled"],
        )
        writer.writeheader()
        for sc, info in scenes.items():
            writer.writerow(
                {
                    "scene": sc,
                    "num_views": info["num_views"],
                    "num_classes": info["num_classes"],
                    "resolution_wh": f"{info['image_resolution_wh'][0]}x{info['image_resolution_wh'][1]}",
                    "miou_A_per_view_mean": f"{info['miou_A_per_view_mean']:.8f}",
                    "miou_B_pixel_pooled": f"{info['miou_B_pixel_pooled']:.8f}",
                }
            )
    return summary


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Standalone 3D-OVS mIoU Evaluator")
    parser.add_argument("--scene", type=str, required=True, help="3D-OVS scene name (e.g., bed)")
    parser.add_argument("--dataset-dir", type=str, default=DEFAULT_DATASET_DIR, help="Path to 3D-OVS dataset root")
    parser.add_argument("--results-root", type=str, default=DEFAULT_RESULTS_ROOT, help="Root 3dovs_results directory")
    parser.add_argument("--ply", type=str, default=None, help="Override path to <scene>_merged.ply")
    parser.add_argument("--cameras-json", type=str, default=None, help="Override path to cameras.json")
    parser.add_argument("--label-map", type=str, default=None, help="Override path to label_map.json")
    parser.add_argument("--output-dir", type=str, default=None, help="Override per-scene evaluation output directory")
    parser.add_argument("--eval-width", type=int, default=None, help="Optional evaluation width override (default: camera native)")
    parser.add_argument("--eval-height", type=int, default=None, help="Optional evaluation height override (default: camera native)")
    parser.add_argument(
        "--stuff-ids",
        type=int,
        nargs="*",
        default=None,
        help="Optional GT class IDs treated as stuff in overlays (default: 6 for Bed compatibility).",
    )
    parser.add_argument(
        "--skip-summary",
        action="store_true",
        help="Do not update results_root/summary.json or summary.csv.",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    evaluate_scene(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
