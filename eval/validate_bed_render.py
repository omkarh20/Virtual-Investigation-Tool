import argparse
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

from diff_gaussian_rasterization import GaussianRasterizationSettings, GaussianRasterizer
from evaluate_lerf_ovs_official import CameraInfo, load_ply

DEFAULT_PATHS = {
    "merged_ply": os.path.join(SCRIPT_DIR, "3dovs_results", "bed", "bed_merged.ply"),
    "cameras_json": os.path.join(SCRIPT_DIR, "3dovs_results", "bed", "cameras.json"),
    "label_map": os.path.join(SCRIPT_DIR, "3dovs_results", "bed", "label_map.json"),
    "images_dir": "/home/cave/Capstone3D/3D-OVS/bed/images",
    "segmentations_dir": "/home/cave/Capstone3D/3D-OVS/bed/segmentations",
    "output_dir": os.path.join(SCRIPT_DIR, "3dovs_results", "bed", "visual_validation"),
}

TARGET_CAMERAS = ["00.jpg", "04.jpg", "10.jpg", "23.jpg", "30.jpg"]

# Fixed consistent RGB color palette across all views for IDs 0..7.
# Preserves Bed colors for IDs 0..6 and adds ID 7 (Bench: dressing doll).
CLASS_COLOR_PALETTE_RGB = {
    0: (20, 20, 20),       # background / unassigned
    1: (220, 45, 45),      # Bed: red bag | Bench: pebbled concrete wall
    2: (45, 110, 230),     # Bed: black leather shoe | Bench: wood
    3: (245, 205, 35),     # Bed: banana | Bench: Portuguese egg tart
    4: (40, 190, 95),      # Bed: hand | Bench: orange cat
    5: (200, 60, 210),     # Bed: camera | Bench: green grape
    6: (235, 235, 225),    # Bed: white sheet | Bench: mini offroad car
    7: (20, 215, 215),     # Bench: dressing doll
}


def colorize_label_map(label_map_2d: np.ndarray, palette: dict | None = None) -> np.ndarray:
    """Convert an (H, W) integer label map to a consistent (H, W, 3) RGB uint8 image."""
    active_palette = CLASS_COLOR_PALETTE_RGB if palette is None else palette
    h, w = label_map_2d.shape
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    for cid, color in active_palette.items():
        mask = label_map_2d == cid
        if np.any(mask):
            rgb[mask] = color
    return rgb


def render_semantic_prediction(
    cam: CameraInfo,
    gs_data: dict,
    class_ids: list,
    bg_threshold: float = 0.1,
) -> tuple[np.ndarray, np.ndarray]:
    """Render each semantic class (IDs > 0) via multi-pass 3DGS rasterization.

    Gaussians with label == 0 stay black (0, 0, 0) in every pass so they still
    participate in alpha compositing/occlusion without voting for any foreground class.
    Pixels whose winning channel response <= bg_threshold remain explicitly label 0.
    """
    num_classes = len(class_ids)
    passes = math.ceil(num_classes / 3.0)
    pred_channels = []

    scales_exp = torch.exp(gs_data["scales"])
    rotations_norm = torch.nn.functional.normalize(gs_data["rots"], p=2, dim=-1)
    means2d_dummy = torch.zeros_like(gs_data["xyz"][..., :2], requires_grad=False).cuda()

    for p in range(passes):
        chunk_ids = class_ids[p * 3 : (p + 1) * 3]
        colors = torch.zeros((gs_data["xyz"].shape[0], 3), dtype=torch.float32, device="cuda")
        for i, pid in enumerate(chunk_ids):
            colors[gs_data["labels"] == pid, i] = 1.0

        raster_settings = GaussianRasterizationSettings(
            image_height=cam.height,
            image_width=cam.width,
            tanfovx=math.tan(cam.fovx * 0.5),
            tanfovy=math.tan(cam.fovy * 0.5),
            bg=torch.zeros(3, dtype=torch.float32, device="cuda"),
            scale_modifier=1.0,
            viewmatrix=cam.world_view_transform,
            projmatrix=cam.full_proj_transform,
            sh_degree=0,
            campos=cam.camera_center,
            prefiltered=False,
            debug=False,
            antialiasing=False,
        )
        rasterizer = GaussianRasterizer(raster_settings=raster_settings)

        with torch.no_grad():
            render_out = rasterizer(
                means3D=gs_data["xyz"],
                means2D=means2d_dummy,
                shs=None,
                colors_precomp=colors,
                opacities=gs_data["opacity"],
                scales=scales_exp,
                rotations=rotations_norm,
                cov3D_precomp=None,
            )

        rendered_image = render_out[0]
        for i in range(len(chunk_ids)):
            pred_channels.append(rendered_image[i].detach().cpu())

        del rasterizer, raster_settings, render_out, rendered_image, colors
        torch.cuda.empty_cache()

    stacked = torch.stack(pred_channels, dim=0)  # (C, H, W)
    max_vals, max_idx = torch.max(stacked, dim=0)
    max_vals_np = max_vals.numpy()
    max_idx_np = max_idx.numpy()

    pred_label_map = np.zeros((cam.height, cam.width), dtype=np.int32)
    for i, pid in enumerate(class_ids):
        valid_pixels = (max_idx_np == i) & (max_vals_np > bg_threshold)
        pred_label_map[valid_pixels] = pid

    return pred_label_map, max_vals_np


def load_and_verify_gt_masks(
    view_dir: str,
    class_items: list,
    expected_hw: tuple[int, int],
) -> tuple[np.ndarray, dict]:
    """Load RGBA PNG masks for one view, verify alpha binarization, and assemble label map."""
    h, w = expected_hw
    gt_label_map = np.zeros((h, w), dtype=np.int32)
    coverage_count = np.zeros((h, w), dtype=np.int32)
    mask_stats = {}

    for cid, cname in class_items:
        mask_path = os.path.join(view_dir, f"{cname}.png")
        if not os.path.exists(mask_path):
            raise FileNotFoundError(f"GT mask not found: {mask_path}")

        with Image.open(mask_path) as im:
            mode = im.mode
            arr = np.array(im)

        if arr.ndim != 3 or arr.shape[2] != 4:
            raise ValueError(f"Expected RGBA mask at {mask_path}, got shape {arr.shape}, mode={mode}")
        if arr.shape[:2] != (h, w):
            raise ValueError(f"GT mask shape {arr.shape[:2]} != expected {(h, w)} at {mask_path}")

        alpha = arr[:, :, 3]
        alpha_unique = sorted(int(v) for v in np.unique(alpha))
        if not set(alpha_unique).issubset({0, 255}):
            raise ValueError(f"Unexpected non-binary alpha values {alpha_unique} in {mask_path}")

        # Verify threshold > 127 agrees identically with alpha > 0
        fg_bin = alpha > 127
        if not np.array_equal(fg_bin, alpha > 0):
            raise ValueError(f"Alpha binarization ambiguity in {mask_path}")

        gt_label_map[fg_bin] = cid
        coverage_count += fg_bin.astype(np.int32)
        mask_stats[cname] = {
            "mode": mode,
            "shape": list(arr.shape),
            "alpha_unique": alpha_unique,
            "foreground_pixels": int(np.sum(fg_bin)),
        }

    overlap_pixels = int(np.sum(coverage_count > 1))
    uncovered_pixels = int(np.sum(coverage_count == 0))
    if overlap_pixels != 0 or uncovered_pixels != 0:
        raise AssertionError(
            f"GT masks in {view_dir} do not partition frame cleanly: "
            f"overlap={overlap_pixels}, uncovered={uncovered_pixels}"
        )

    return gt_label_map, {
        "masks": mask_stats,
        "overlap_pixels": overlap_pixels,
        "uncovered_pixels": uncovered_pixels,
    }


def create_overlay_image(
    rgb_img: np.ndarray,
    pred_map: np.ndarray,
    gt_map: np.ndarray,
    foreground_ids: list,
    stuff_ids: tuple[int, ...] = (6,),
    palette: dict | None = None,
) -> np.ndarray:
    """Create full-res visual overlay: RGB + Pred tint + mismatch tint + GT contours."""
    pred_rgb = colorize_label_map(pred_map, palette=palette).astype(np.float32)
    base_rgb = rgb_img.astype(np.float32)

    stuff_set = {int(cid) for cid in stuff_ids}
    fg_ids = [int(cid) for cid in foreground_ids if int(cid) not in stuff_set]

    # Blend prediction palette onto RGB (stronger blend on foreground objects than stuff)
    overlay = base_rgb.copy()
    is_fg_pred = np.isin(pred_map, fg_ids) if fg_ids else np.zeros_like(pred_map, dtype=bool)
    is_stuff_pred = np.isin(pred_map, list(stuff_set)) if stuff_set else np.zeros_like(pred_map, dtype=bool)
    is_bg_pred = pred_map == 0

    overlay[is_fg_pred] = 0.55 * base_rgb[is_fg_pred] + 0.45 * pred_rgb[is_fg_pred]
    overlay[is_stuff_pred] = 0.80 * base_rgb[is_stuff_pred] + 0.20 * pred_rgb[is_stuff_pred]
    overlay[is_bg_pred] = 0.40 * base_rgb[is_bg_pred] + 0.60 * np.array([255.0, 0.0, 0.0], dtype=np.float32)

    # Highlight prediction/GT disagreement pixels gently in bright crimson-pink
    mismatch = pred_map != gt_map
    overlay[mismatch] = 0.65 * overlay[mismatch] + 0.35 * np.array([255.0, 30.0, 90.0], dtype=np.float32)

    overlay_u8 = np.clip(overlay, 0, 255).astype(np.uint8)
    overlay_bgr = cv2.cvtColor(overlay_u8, cv2.COLOR_RGB2BGR)

    # Draw crisp bright cyan (BGR: 255, 255, 0) GT boundaries for foreground object classes
    for cid in fg_ids:
        gt_bin = (gt_map == cid).astype(np.uint8) * 255
        contours, _ = cv2.findContours(gt_bin, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        cv2.drawContours(overlay_bgr, contours, -1, (255, 255, 0), thickness=4)

    return cv2.cvtColor(overlay_bgr, cv2.COLOR_BGR2RGB)


def run_visual_validation(args: argparse.Namespace) -> dict:
    with open(args.label_map, "r", encoding="utf-8") as f:
        label_map = json.load(f)

    # Explicit unassigned label 0 check + ordered non-background classes (1..6)
    if str(0) not in label_map:
        raise ValueError(f"label_map.json missing explicit background key '0': {label_map}")
    class_items = sorted(
        [(int(k), v) for k, v in label_map.items() if int(k) > 0],
        key=lambda x: x[0],
    )
    class_ids = [cid for cid, _ in class_items]
    expected_ids = [1, 2, 3, 4, 5, 6]
    if class_ids != expected_ids:
        raise ValueError(f"Expected class IDs {expected_ids}, found {class_ids}")

    print(f"Loading merged PLY via evaluate_miou.load_ply: {args.merged_ply}")
    gs_data = load_ply(args.merged_ply)
    kept_gaussians = int(gs_data["xyz"].shape[0])
    labels_np = gs_data["labels"].detach().cpu().numpy()
    u_lbls, c_lbls = np.unique(labels_np, return_counts=True)
    kept_label_counts = {int(k): int(v) for k, v in zip(u_lbls, c_lbls)}
    unassigned_kept = kept_label_counts.get(0, 0)
    print(f"  Kept Gaussians after opacity > 0.005 filter: {kept_gaussians}")
    print(f"  Label counts in kept Gaussians: {kept_label_counts} (unassigned label 0: {unassigned_kept})")

    with open(args.cameras_json, "r", encoding="utf-8") as f:
        cameras_data = json.load(f)
    cam_dict = {c["img_name"]: CameraInfo(c) for c in cameras_data}

    missing_cams = [name for name in TARGET_CAMERAS if name not in cam_dict]
    if missing_cams:
        raise KeyError(f"Missing target cameras in {args.cameras_json}: {missing_cams}")

    os.makedirs(args.output_dir, exist_ok=True)
    per_view_reports = {}
    all_checks_passed = True

    for img_name in TARGET_CAMERAS:
        view_id = os.path.splitext(img_name)[0]
        cam = cam_dict[img_name]
        print(f"\nRendering view {view_id} ({img_name}) at {cam.width}x{cam.height}...")

        rgb_path = os.path.join(args.images_dir, img_name)
        if not os.path.exists(rgb_path):
            raise FileNotFoundError(f"Original RGB image not found: {rgb_path}")
        with Image.open(rgb_path) as rgb_im:
            rgb_np = np.array(rgb_im.convert("RGB"))

        if rgb_np.shape[:2] != (cam.height, cam.width):
            raise AssertionError(
                f"RGB shape {rgb_np.shape[:2]} != camera {(cam.height, cam.width)} for {img_name}"
            )

        pred_map, max_vals = render_semantic_prediction(
            cam=cam,
            gs_data=gs_data,
            class_ids=class_ids,
            bg_threshold=0.1,
        )

        gt_map, gt_verify = load_and_verify_gt_masks(
            view_dir=os.path.join(args.segmentations_dir, view_id),
            class_items=class_items,
            expected_hw=(cam.height, cam.width),
        )

        dims_match = (pred_map.shape == gt_map.shape == rgb_np.shape[:2] == (cam.height, cam.width))
        u_pred, c_pred = np.unique(pred_map, return_counts=True)
        pred_pix_counts = {int(k): int(v) for k, v in zip(u_pred, c_pred)}
        pred_ids_present = sorted(int(k) for k in u_pred if int(k) > 0)
        all_six_present = (pred_ids_present == expected_ids)

        u_gt, c_gt = np.unique(gt_map, return_counts=True)
        gt_pix_counts = {int(k): int(v) for k, v in zip(u_gt, c_gt)}

        pred_vis = colorize_label_map(pred_map)
        gt_vis = colorize_label_map(gt_map)
        overlay_vis = create_overlay_image(rgb_np, pred_map, gt_map, class_ids)

        out_rgb = os.path.join(args.output_dir, f"rgb_{view_id}.png")
        out_pred = os.path.join(args.output_dir, f"pred_{view_id}.png")
        out_gt = os.path.join(args.output_dir, f"gt_{view_id}.png")
        out_overlay = os.path.join(args.output_dir, f"overlay_{view_id}.png")

        Image.fromarray(rgb_np).save(out_rgb)
        Image.fromarray(pred_vis).save(out_pred)
        Image.fromarray(gt_vis).save(out_gt)
        Image.fromarray(overlay_vis).save(out_overlay)

        total_px = cam.height * cam.width
        pred_sheet_px = pred_pix_counts.get(6, 0)
        gt_sheet_px = gt_pix_counts.get(6, 0)
        unassigned_px = pred_pix_counts.get(0, 0)

        view_ok = dims_match and all_six_present and gt_verify["overlap_pixels"] == 0 and gt_verify["uncovered_pixels"] == 0
        if not view_ok:
            all_checks_passed = False

        print(
            f"  [PASS={view_ok}] dims={pred_map.shape[1]}x{pred_map.shape[0]}, "
            f"classes={pred_ids_present}, unassigned_px={unassigned_px}, "
            f"white_sheet_pred={pred_sheet_px} ({100.0 * pred_sheet_px / total_px:.2f}%), "
            f"white_sheet_gt={gt_sheet_px} ({100.0 * gt_sheet_px / total_px:.2f}%)"
        )

        per_view_reports[view_id] = {
            "view_id": view_id,
            "camera_img_name": img_name,
            "camera_uid": int(cam.uid),
            "intrinsics": {"fx": cam.fx, "fy": cam.fy},
            "rendered_dimensions_hw": [int(pred_map.shape[0]), int(pred_map.shape[1])],
            "gt_dimensions_hw": [int(gt_map.shape[0]), int(gt_map.shape[1])],
            "rgb_dimensions_hw": [int(rgb_np.shape[0]), int(rgb_np.shape[1])],
            "dimensions_match": dims_match,
            "rendered_class_ids_present": pred_ids_present,
            "all_six_classes_represented": all_six_present,
            "unassigned_label0_pixels": unassigned_px,
            "predicted_pixel_counts_by_id": pred_pix_counts,
            "gt_pixel_counts_by_id": gt_pix_counts,
            "white_sheet_residual_pixels": {
                "predicted": pred_sheet_px,
                "gt": gt_sheet_px,
                "predicted_fraction": round(pred_sheet_px / total_px, 6),
                "gt_fraction": round(gt_sheet_px / total_px, 6),
            },
            "gt_mask_verification": gt_verify,
            "max_channel_response_min_max": [float(max_vals.min()), float(max_vals.max())],
            "outputs": {
                "rgb": out_rgb,
                "prediction": out_pred,
                "gt": out_gt,
                "overlay": out_overlay,
            },
            "validation_status": "PASS" if view_ok else "FAIL",
        }

    report = {
        "scene": "bed",
        "merged_ply_path": args.merged_ply,
        "cameras_json_path": args.cameras_json,
        "label_map_path": args.label_map,
        "label_map": label_map,
        "color_palette_rgb": {
            str(k): list(CLASS_COLOR_PALETTE_RGB[k]) for k in [0] + class_ids
        },
        "opacity_filter_threshold": 0.005,
        "gaussians_kept_after_opacity_filter": kept_gaussians,
        "kept_gaussian_counts_by_label": kept_label_counts,
        "unassigned_label0_gaussians_kept": unassigned_kept,
        "prediction_bg_threshold": 0.1,
        "target_cameras": TARGET_CAMERAS,
        "all_views_passed": all_checks_passed,
        "validation_status": "PASS" if all_checks_passed else "FAIL",
        "views": per_view_reports,
    }

    report_path = os.path.join(args.output_dir, "visual_validation_report.json")
    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=4)
        f.write("\n")

    print(f"\nSaved visual validation report to {report_path}")
    print(f"Overall validation status: {report['validation_status']}")
    return report


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Render merged Bed semantic PLY from all 5 3D-OVS test cameras and save visual comparisons."
    )
    parser.add_argument("--merged-ply", type=str, default=DEFAULT_PATHS["merged_ply"])
    parser.add_argument("--cameras-json", type=str, default=DEFAULT_PATHS["cameras_json"])
    parser.add_argument("--label-map", type=str, default=DEFAULT_PATHS["label_map"])
    parser.add_argument("--images-dir", type=str, default=DEFAULT_PATHS["images_dir"])
    parser.add_argument("--segmentations-dir", type=str, default=DEFAULT_PATHS["segmentations_dir"])
    parser.add_argument("--output-dir", type=str, default=DEFAULT_PATHS["output_dir"])
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    report = run_visual_validation(args)
    return 0 if report["validation_status"] == "PASS" else 1


if __name__ == "__main__":
    sys.exit(main())

