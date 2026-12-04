#!/usr/bin/env python3
"""
LERF-OVS Annotation-Aware What-If Diagnostic Evaluator
======================================================

Sensitivity analysis assessing the impact of grouping semantically equivalent
or inconsistently separated GT labels into object-level categories across
all four LERF-OVS scenes (Figurines, Ramen, Teatime, Waldo Kitchen).

Diagnostic Protocols:
1. Protocol A: Reference (Official benchmark protocol, full denominator, independent queries)
2. Protocol B: Conservative (Merges verified duplicate whole-object synonymous categories)
3. Protocol C: Broader (Merges inconsistent part-level categories into whole-object supercategories)

Imports camera projection, PLY loader, rasterizer, and GT mask builder directly from
evaluate_lerf_ovs_official to ensure 100% bit-for-bit consistency.
"""

import os
import sys
import json
import math
import hashlib
from pathlib import Path
from collections import defaultdict

import numpy as np
import torch
import cv2

# Import official reference evaluator primitives from eval/
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from evaluate_lerf_ovs_official import (
    CameraInfo,
    load_ply,
    render_query_silhouette,
    build_gt_binary_mask,
    normalize_class_name,
    compute_file_hash,
    OFFICIAL_BENCHMARK_CLASSES
)

# Scene Configuration: PLY and Label Map inputs
SCENE_CONFIGS = {
    "figurines": {
        "ply": "/home/cave/Desktop/outputs/final_updated_export/point_cloud.ply",
        "label_map": {
            "1": "green apple", "2": "miffy", "3": "toy cat statue", "4": "old camera",
            "5": "rubber duck with buoy", "6": "toy elephant", "7": "green toy chair",
            "8": "porcelain hand", "9": "tesla door handle", "10": "pink ice cream",
            "11": "jake", "12": "pumpkin", "13": "rubics cube", "14": "rubber duck with hat",
            "15": "spatula", "16": "waldo", "17": "red toy chair", "18": "red apple",
            "19": "pikachu"
        }
    },
    "ramen": {
        "ply": "dev/paper/lerf_ovs_results/ramen/ramen_merged.ply",
        "label_map_file": "dev/paper/lerf_ovs_results/ramen/label_map.json"
    },
    "teatime": {
        "ply": "dev/paper/lerf_ovs_results/teatime/teatime_merged_candidate.ply",
        "label_map_file": "dev/paper/lerf_ovs_results/teatime/official_evaluation/label_map_official.json"
    },
    "waldo_kitchen": {
        "ply": "dev/paper/lerf_ovs_results/waldo_kitchen/gt_blind_candidate/waldo_kitchen_merged.ply",
        "label_map_file": "dev/paper/lerf_ovs_results/waldo_kitchen/gt_blind_candidate/label_map.json"
    }
}


def evaluate_scene(scene_name: str, dataset_dir: str, mappings_data: dict, pred_thresh: float = 0.5):
    print(f"\n{'#' * 80}")
    print(f" EVALUATING SCENE: {scene_name.upper()}")
    print(f"{'#' * 80}")

    conf = SCENE_CONFIGS[scene_name]
    ply_path = conf["ply"]
    if "label_map_file" in conf:
        with open(conf["label_map_file"]) as f:
            raw_label_map = json.load(f)
    else:
        raw_label_map = conf["label_map"]

    name_to_pred_id = {normalize_class_name(v): int(k) for k, v in raw_label_map.items()}

    print(f"Loading PLY: {ply_path}")
    gs_data = load_ply(ply_path)
    print(f"Loaded {gs_data['xyz'].shape[0]:,} active Gaussians.")

    cam_json_path = os.path.join(dataset_dir, scene_name, "output", "cameras.json")
    with open(cam_json_path) as f:
        cameras_data = json.load(f)
    cam_dict = {c["img_name"]: CameraInfo(c) for c in cameras_data}

    label_dir = os.path.join(dataset_dir, "label", scene_name)
    gt_frame_files = sorted([f for f in os.listdir(label_dir) if f.endswith(".json")])
    gt_frames = []
    for fname in gt_frame_files:
        with open(os.path.join(label_dir, fname)) as f:
            gt_frames.append((fname, json.load(f)))

    official_classes = OFFICIAL_BENCHMARK_CLASSES[scene_name]

    # Pre-render prediction binary masks per view and predicted label ID: (img_name, pid) -> pred_binary
    print("Pre-rendering predicted label silhouettes across test views...")
    pred_cache = {}
    for fname, frame_data in gt_frames:
        img_name = frame_data["info"]["name"]
        if img_name not in cam_dict:
            continue
        cam = cam_dict[img_name]
        for cname, pid in name_to_pred_id.items():
            cache_key = (img_name, pid)
            if cache_key not in pred_cache:
                selected = (gs_data["labels"] == pid)
                sil = render_query_silhouette(gs_data, selected, cam)
                pred_binary = (sil > pred_thresh).astype(np.uint8)
                pred_cache[cache_key] = pred_binary

    # Define protocols to evaluate
    protocols = ["reference", "conservative", "broader"]
    scene_mappings = mappings_data["scenes"][scene_name]

    scene_results = {}

    for proto in protocols:
        proto_cfg = scene_mappings[proto]
        groupings = proto_cfg.get("groupings", {})

        # Build supercategory definitions: group_name -> list of member official classes
        grouped_classes = {}
        assigned_official = set()
        for gname, members in groupings.items():
            grouped_classes[gname] = members
            for m in members:
                assigned_official.add(normalize_class_name(m))

        # Remaining un-grouped official classes retain 1:1 mapping
        for cname in official_classes:
            if normalize_class_name(cname) not in assigned_official:
                grouped_classes[cname] = [cname]

        print(f"\n--- Protocol: {proto.upper()} ({len(grouped_classes)} Grouped Categories) ---")

        per_group_ious = {g: [] for g in grouped_classes}
        per_group_records = {g: [] for g in grouped_classes}
        all_query_ious = []

        for fname, frame_data in gt_frames:
            img_name = frame_data["info"]["name"]
            if img_name not in cam_dict:
                continue
            cam = cam_dict[img_name]

            for gname, members in grouped_classes.items():
                # Union GT masks of all members in this view
                gt_union = np.zeros((cam.height, cam.width), dtype=np.uint8)
                any_present_in_gt = False
                for m in members:
                    m_gt, found = build_gt_binary_mask(frame_data, m, cam.height, cam.width)
                    if found:
                        gt_union = np.logical_or(gt_union, m_gt)
                        any_present_in_gt = True

                # If no member is present in GT for this frame, skip per official protocol
                if not any_present_in_gt:
                    continue

                # Union Prediction masks of all members in this view
                pred_union = np.zeros((cam.height, cam.width), dtype=np.uint8)
                for m in members:
                    norm_m = normalize_class_name(m)
                    if norm_m in name_to_pred_id:
                        pid = name_to_pred_id[norm_m]
                        p_mask = pred_cache.get((img_name, pid), np.zeros((cam.height, cam.width), dtype=np.uint8))
                        pred_union = np.logical_or(pred_union, p_mask)

                gt_px = int(gt_union.sum())
                pred_px = int(pred_union.sum())
                intersection = int(np.logical_and(gt_union, pred_union).sum())
                union = int(np.logical_or(gt_union, pred_union).sum())

                iou = (intersection / union) if union > 0 else 0.0
                acc025 = 1.0 if iou >= 0.25 else 0.0
                acc050 = 1.0 if iou >= 0.50 else 0.0

                per_group_ious[gname].append(iou)
                all_query_ious.append(iou)

                per_group_records[gname].append({
                    "frame": fname,
                    "image_name": img_name,
                    "gt_pixels": gt_px,
                    "pred_pixels": pred_px,
                    "intersection": intersection,
                    "union": union,
                    "iou": round(iou, 6),
                    "acc_025": acc025,
                    "acc_050": acc050
                })

        # Summarize metrics for this protocol
        class_macro_ious = []
        class_macro_acc025 = []
        class_macro_acc050 = []
        mapped_group_ious = []

        per_group_summary = {}
        for gname, members in grouped_classes.items():
            ious_list = per_group_ious[gname]
            num_views = len(ious_list)
            is_mapped = any(normalize_class_name(m) in name_to_pred_id for m in members)

            if num_views > 0:
                mean_iou = float(np.mean(ious_list))
                acc025 = float(np.mean([1.0 if x >= 0.25 else 0.0 for x in ious_list]))
                acc050 = float(np.mean([1.0 if x >= 0.50 else 0.0 for x in ious_list]))
            else:
                mean_iou = 0.0
                acc025 = 0.0
                acc050 = 0.0

            class_macro_ious.append(mean_iou)
            class_macro_acc025.append(acc025)
            class_macro_acc050.append(acc050)
            if is_mapped:
                mapped_group_ious.append(mean_iou)

            status_str = "MAPPED" if is_mapped else "UNMAPPED (0.0)"
            print(f"  {gname:<26} | {num_views:<3} views | {mean_iou*100:6.2f}% | {acc025*100:6.2f}% | {acc050*100:6.2f}% | {status_str}")

            per_group_summary[gname] = {
                "members": members,
                "is_mapped": is_mapped,
                "present_views_count": num_views,
                "per_view_ious": [round(x, 6) for x in ious_list],
                "mean_iou": round(mean_iou, 6),
                "acc_025": round(acc025, 6),
                "acc_050": round(acc050, 6),
                "view_details": per_group_records[gname]
            }

        macro_miou = float(np.mean(class_macro_ious))
        macro_acc025 = float(np.mean(class_macro_acc025))
        macro_acc050 = float(np.mean(class_macro_acc050))
        mapped_macro_miou = float(np.mean(mapped_group_ious)) if mapped_group_ious else 0.0

        query_miou = float(np.mean(all_query_ious)) if all_query_ious else 0.0
        query_acc025 = float((np.array(all_query_ious) >= 0.25).sum() / len(all_query_ious)) if all_query_ious else 0.0
        query_acc050 = float((np.array(all_query_ious) >= 0.50).sum() / len(all_query_ious)) if all_query_ious else 0.0

        print(f"  --> Class-Macro mIoU:    {macro_miou*100:6.2f}% ({len(grouped_classes)} categories)")
        print(f"  --> Mapped Macro mIoU:   {mapped_macro_miou*100:6.2f}% ({len(mapped_group_ious)} mapped)")
        print(f"  --> Query-Pooled mIoU:   {query_miou*100:6.2f}% ({len(all_query_ious)} queries)")
        print(f"  --> Class-Macro Acc@0.25: {macro_acc025*100:6.2f}% | Acc@0.50: {macro_acc050*100:6.2f}%")
        print(f"  --> Query-Pooled Acc@0.25: {query_acc025*100:6.2f}% | Acc@0.50: {query_acc050*100:6.2f}%")

        scene_results[proto] = {
            "class_count": len(grouped_classes),
            "mapped_class_count": len(mapped_group_ious),
            "total_query_instances": len(all_query_ious),
            "metrics": {
                "class_macro_miou": round(macro_miou, 6),
                "class_macro_acc025": round(macro_acc025, 6),
                "class_macro_acc050": round(macro_acc050, 6),
                "query_pooled_miou": round(query_miou, 6),
                "query_pooled_acc025": round(query_acc025, 6),
                "query_pooled_acc050": round(query_acc050, 6),
                "mapped_only_macro_miou": round(mapped_macro_miou, 6)
            },
            "per_group_results": per_group_summary
        }

    del gs_data, pred_cache
    torch.cuda.empty_cache()
    return scene_results


def main():
    print("=" * 80)
    print(" LERF-OVS ANNOTATION-AWARE WHAT-IF DIAGNOSTIC SENSITIVITY EVALUATION")
    print("=" * 80)

    dataset_dir = "/home/cave/Capstone3D/lerf_ovs"
    mappings_path = "dev/paper/lerf_ovs_results/annotation_aware_diagnostics/grouping_mappings.json"
    with open(mappings_path) as f:
        mappings_data = json.load(f)

    output_dir = "dev/paper/lerf_ovs_results/annotation_aware_diagnostics"
    os.makedirs(output_dir, exist_ok=True)

    scenes = ["figurines", "ramen", "teatime", "waldo_kitchen"]
    all_scene_results = {}

    for s in scenes:
        all_scene_results[s] = evaluate_scene(s, dataset_dir, mappings_data)

    # Compute unweighted 4-scene arithmetic means across protocols
    four_scene_means = {}
    for proto in ["reference", "conservative", "broader"]:
        proto_macros = [all_scene_results[s][proto]["metrics"]["class_macro_miou"] for s in scenes]
        proto_micros = [all_scene_results[s][proto]["metrics"]["query_pooled_miou"] for s in scenes]
        proto_a25 = [all_scene_results[s][proto]["metrics"]["class_macro_acc025"] for s in scenes]
        proto_a50 = [all_scene_results[s][proto]["metrics"]["class_macro_acc050"] for s in scenes]
        proto_mapped = [all_scene_results[s][proto]["metrics"]["mapped_only_macro_miou"] for s in scenes]

        four_scene_means[proto] = {
            "unweighted_mean_class_macro_miou": round(float(np.mean(proto_macros)), 6),
            "unweighted_mean_query_pooled_miou": round(float(np.mean(proto_micros)), 6),
            "unweighted_mean_class_macro_acc025": round(float(np.mean(proto_a25)), 6),
            "unweighted_mean_class_macro_acc050": round(float(np.mean(proto_a50)), 6),
            "unweighted_mean_mapped_macro_miou": round(float(np.mean(proto_mapped)), 6),
            "per_scene_macro_miou": {s: all_scene_results[s][proto]["metrics"]["class_macro_miou"] for s in scenes}
        }

    # Separate Ramen Sensitivity: Napkin misplacement in frame 60
    ramen_ref_ious = [all_scene_results["ramen"]["reference"]["per_group_results"][c]["mean_iou"] for c in OFFICIAL_BENCHMARK_CLASSES["ramen"]]
    ramen_napkin_records = all_scene_results["ramen"]["reference"]["per_group_results"]["napkin"]["view_details"]
    clean_napkin_ious = [v["iou"] for v in ramen_napkin_records if v["frame"] != "frame_00060.json"]
    clean_napkin_mean = float(np.mean(clean_napkin_ious))
    ramen_clean_napkin_class_ious = list(ramen_ref_ious)
    napkin_idx = OFFICIAL_BENCHMARK_CLASSES["ramen"].index("napkin")
    ramen_clean_napkin_class_ious[napkin_idx] = clean_napkin_mean
    ramen_clean_napkin_macro_miou = float(np.mean(ramen_clean_napkin_class_ious))

    ramen_sensitivity = {
        "official_napkin_mean_iou": all_scene_results["ramen"]["reference"]["per_group_results"]["napkin"]["mean_iou"],
        "clean_napkin_mean_iou_excl_frame60": round(clean_napkin_mean, 6),
        "official_ramen_macro_miou": all_scene_results["ramen"]["reference"]["metrics"]["class_macro_miou"],
        "clean_napkin_ramen_macro_miou": round(ramen_clean_napkin_macro_miou, 6),
        "delta_macro_miou": round(ramen_clean_napkin_macro_miou - all_scene_results["ramen"]["reference"]["metrics"]["class_macro_miou"], 6)
    }

    print("\n" + "=" * 80)
    print(" FOUR-SCENE UNWEIGHTED ARITHMETIC MEANS")
    print("=" * 80)
    for proto in ["reference", "conservative", "broader"]:
        m = four_scene_means[proto]
        print(f"Protocol {proto.upper():<12}: Macro mIoU = {m['unweighted_mean_class_macro_miou']*100:6.2f}% | Mapped mIoU = {m['unweighted_mean_mapped_macro_miou']*100:6.2f}% | Query-Pooled mIoU = {m['unweighted_mean_query_pooled_miou']*100:6.2f}%")
        print(f"  Per-scene: Figurines={m['per_scene_macro_miou']['figurines']*100:.2f}%, Ramen={m['per_scene_macro_miou']['ramen']*100:.2f}%, Teatime={m['per_scene_macro_miou']['teatime']*100:.2f}%, WaldoKitchen={m['per_scene_macro_miou']['waldo_kitchen']*100:.2f}%")

    print("\n" + "=" * 80)
    print(" SEPARATE RAMEN NAPKIN SENSITIVITY")
    print("=" * 80)
    print(f"Official Napkin Mean IoU:          {ramen_sensitivity['official_napkin_mean_iou']*100:.2f}%")
    print(f"Excluding Frame 60 Misplacement:   {ramen_sensitivity['clean_napkin_mean_iou_excl_frame60']*100:.2f}% (+{clean_napkin_mean*100 - ramen_sensitivity['official_napkin_mean_iou']*100:.2f}%)")
    print(f"Official 14-Class Ramen Macro mIoU: {ramen_sensitivity['official_ramen_macro_miou']*100:.2f}%")
    print(f"Ramen Macro mIoU (Clean Napkin):   {ramen_sensitivity['clean_napkin_ramen_macro_miou']*100:.2f}% (+{ramen_sensitivity['delta_macro_miou']*100:.2f}%)")

    final_payload = {
        "title": "LERF-OVS Annotation-Aware What-If Diagnostic Evaluation Results",
        "description": "Sensitivity analysis assessing impact of grouping semantically equivalent or inconsistently separated GT labels across all four LERF-OVS scenes.",
        "input_hashes": {
            "evaluator_script": compute_file_hash(__file__),
            "grouping_mappings": compute_file_hash(mappings_path),
            "figurines_ply": compute_file_hash(SCENE_CONFIGS["figurines"]["ply"]),
            "ramen_ply": compute_file_hash(SCENE_CONFIGS["ramen"]["ply"]),
            "teatime_ply": compute_file_hash(SCENE_CONFIGS["teatime"]["ply"]),
            "waldo_kitchen_ply": compute_file_hash(SCENE_CONFIGS["waldo_kitchen"]["ply"])
        },
        "four_scene_unweighted_means": four_scene_means,
        "ramen_annotation_error_sensitivity": ramen_sensitivity,
        "scenes": all_scene_results
    }

    out_json_path = os.path.join(output_dir, "annotation_aware_diagnostic_results.json")
    with open(out_json_path, "w") as f:
        json.dump(final_payload, f, indent=2)
    print(f"\nSaved machine-readable diagnostic results to: {out_json_path}")


if __name__ == "__main__":
    main()
