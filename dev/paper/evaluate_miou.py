import os
import sys
import json
import argparse
import numpy as np
import torch
import math
import cv2
from plyfile import PlyData

try:
    from diff_gaussian_rasterization import GaussianRasterizationSettings, GaussianRasterizer
except ImportError:
    print("Error: diff_gaussian_rasterization is not installed.")
    sys.exit(1)

def getProjectionMatrix(znear, zfar, fovX, fovY):
    tanHalfFovY = math.tan((fovY / 2))
    tanHalfFovX = math.tan((fovX / 2))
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
    def __init__(self, cam_dict):
        self.uid = cam_dict["id"]
        self.image_name = cam_dict["img_name"]
        self.width = cam_dict["width"]
        self.height = cam_dict["height"]
        
        # 3DGS cameras.json typically stores R as R_c2w (transpose of R_w2c)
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
        self.projection_matrix = getProjectionMatrix(self.znear, self.zfar, self.fovx, self.fovy).transpose(0,1).cuda()
        self.full_proj_transform = (self.world_view_transform.unsqueeze(0).bmm(self.projection_matrix.unsqueeze(0))).squeeze(0)
        self.camera_center = torch.tensor(C, dtype=torch.float32).cuda()



def load_ply(path):
    plydata = PlyData.read(path)
    xyz = np.stack((np.asarray(plydata.elements[0]["x"]),
                    np.asarray(plydata.elements[0]["y"]),
                    np.asarray(plydata.elements[0]["z"])),  axis=1)
    opacities = np.asarray(plydata.elements[0]["opacity"])[..., np.newaxis]
    
    features_dc = np.zeros((xyz.shape[0], 3, 1))
    features_dc[:, 0, 0] = np.asarray(plydata.elements[0]["f_dc_0"])
    features_dc[:, 1, 0] = np.asarray(plydata.elements[0]["f_dc_1"])
    features_dc[:, 2, 0] = np.asarray(plydata.elements[0]["f_dc_2"])

    scale_names = [p.name for p in plydata.elements[0].properties if p.name.startswith("scale_")]
    scale_names = sorted(scale_names, key=lambda x: int(x.split('_')[-1]))
    scales = np.zeros((xyz.shape[0], len(scale_names)))
    for idx, attr_name in enumerate(scale_names):
        scales[:, idx] = np.asarray(plydata.elements[0][attr_name])

    rot_names = [p.name for p in plydata.elements[0].properties if p.name.startswith("rot")]
    rot_names = sorted(rot_names, key=lambda x: int(x.split('_')[-1]))
    rots = np.zeros((xyz.shape[0], len(rot_names)))
    for idx, attr_name in enumerate(rot_names):
        rots[:, idx] = np.asarray(plydata.elements[0][attr_name])

    labels = np.asarray(plydata.elements[0]["label"])
    
    # Filter out invisible points to save memory
    # 3DGS activation for opacity is sigmoid. So opacity = inverse_sigmoid(ply_opacity). 
    # Actually, ply stores inverse_sigmoid(opacity) or raw opacity?
    # standard 3DGS saves RAW _opacity (inverse_sigmoid).
    # wait, ply usually saves log-scales, inverse_sigmoid opacities.
    # We'll apply sigmoid to check true opacity.
    
    opacities_sig = 1.0 / (1.0 + np.exp(-opacities[:, 0]))
    valid_mask = opacities_sig > 0.005
    xyz = xyz[valid_mask]
    opacities = opacities_sig[valid_mask, np.newaxis] # Apply sigmoid!
    features_dc = features_dc[valid_mask]
    scales = scales[valid_mask]
    rots = rots[valid_mask]
    labels = labels[valid_mask]
    
    return {
        "xyz": torch.tensor(xyz, dtype=torch.float32).cuda(),
        "opacity": torch.tensor(opacities, dtype=torch.float32).cuda(),
        "features_dc": torch.tensor(features_dc, dtype=torch.float32).cuda(),
        "scales": torch.tensor(scales, dtype=torch.float32).cuda(),
        "rots": torch.tensor(rots, dtype=torch.float32).cuda(),
        "labels": torch.tensor(labels, dtype=torch.int32).cuda()
    }

def main():
    parser = argparse.ArgumentParser(description="mIoU Evaluator for 3DGS")
    parser.add_argument("--segmented_ply", type=str, required=True)
    parser.add_argument("--label_map", type=str, required=True)
    parser.add_argument("--dataset_dir", type=str, required=True)
    parser.add_argument("--scene", type=str, required=True)
    args = parser.parse_args()

    print(f"Loading label map from {args.label_map}...")
    with open(args.label_map, 'r') as f:
        pred_label_map = json.load(f)
    
    print(f"Loading segmented PLY from {args.segmented_ply}...")
    gs_data = load_ply(args.segmented_ply)
    
    # Locate cameras.json
    cam_json_path = os.path.join(args.dataset_dir, args.scene, "output", "cameras.json")
    if not os.path.exists(cam_json_path):
        print(f"Error: {cam_json_path} not found.")
        return
    with open(cam_json_path, 'r') as f:
        cameras_data = json.load(f)
    
    cam_dict = {cam["img_name"]: CameraInfo(cam) for cam in cameras_data}
    
    # Discover GT frames
    label_dir = os.path.join(args.dataset_dir, "label", args.scene)
    gt_frames = []
    if os.path.exists(label_dir):
        for fname in os.listdir(label_dir):
            if fname.endswith(".json"):
                gt_frames.append(os.path.join(label_dir, fname))
    
    if not gt_frames:
        print(f"No GT frames found in {label_dir}")
        return
        
    print(f"Found {len(gt_frames)} GT frames for evaluation.")

    # Harmonize labels
    bg_id = -1
    
    # Specific known mapping for figurines
    manual_mapping = {
        "rubics cube": "red_duck_cube_1", # The cube itself
        "rubber duck with hat": "red_duck_cube_2", # The duck on the cube
        "pirate hat": "red_duck_cube_2", # Pirate hat is on the duck
        "rubber duck with buoy": "duck", # Standalone duck
        "green apple": "apple",
        "red apple": "apple",
        "jake": "jake_dog",
        "old camera": "camera",
        "pumpkin": "pumpkin",
        "toy elephant": "elephant",
        "porcelain hand": "hand",
        "tesla door handle": "handle",
        "green toy chair": "green_chair",
        "pink ice cream": "icecream",
        "spatula": "spoon",
        "toy cat statue": "bunny_cat",
        "miffy": "bunny",
    }
    
    # Reverse lookup for pred_label_map: name -> ID
    name_to_pred_id = {v: int(k) for k, v in pred_label_map.items()}

    gt_to_pred_id = {}
    for gt_frame_path in gt_frames:
        with open(gt_frame_path, 'r') as f:
            frame_data = json.load(f)
        for obj in frame_data.get("objects", []):
            cat = obj["category"]
            if cat not in gt_to_pred_id:
                matched_id = bg_id
                
                # 1. Exact match
                if cat in name_to_pred_id:
                    matched_id = name_to_pred_id[cat]
                # 2. Manual mapping match
                elif cat in manual_mapping and manual_mapping[cat] in name_to_pred_id:
                    matched_id = name_to_pred_id[manual_mapping[cat]]
                # 3. Fallback fuzzy & pipe matching
                else:
                    cat_clean = cat.lower().replace(" ", "")
                    for pname, pid in name_to_pred_id.items():
                        pnames_split = [p.strip().lower().replace(" ", "") for p in pname.split('|')]
                        if cat_clean in pnames_split:
                            matched_id = pid
                            break
                        if pname.lower().replace("_", "") in cat_clean or cat_clean in pname.lower().replace("_", ""):
                            matched_id = pid
                            break
                            
                gt_to_pred_id[cat] = matched_id
                print(f"Mapped GT '{cat}' -> Pred ID {matched_id}")
                
    # Unique predicted IDs that we need to evaluate
    eval_pred_ids = [pid for pid in set(gt_to_pred_id.values()) if pid != bg_id]
    if not eval_pred_ids:
        print("No labels successfully matched. Exiting.")
        return
        
    iou_per_class = {pid: [] for pid in eval_pred_ids}

    # Evaluation Loop
    for gt_frame_path in gt_frames:
        with open(gt_frame_path, 'r') as f:
            frame_data = json.load(f)
            
        img_name = frame_data["info"]["name"]
        if img_name not in cam_dict:
            print(f"Skipping {img_name}, no camera data.")
            continue
            
        cam = cam_dict[img_name]
        
        # Build GT Mask
        gt_mask = np.full((cam.height, cam.width), bg_id, dtype=np.int32)
        present_pids_in_frame = set()
        for obj in frame_data.get("objects", []):
            cat = obj["category"]
            pid = gt_to_pred_id[cat]
            if pid == bg_id:
                continue
            poly = np.array(obj["segmentation"], dtype=np.int32)
            cv2.fillPoly(gt_mask, [poly], pid)
            present_pids_in_frame.add(pid)
            
        # Multi-Pass Rasterization
        num_classes = len(eval_pred_ids)
        passes = math.ceil(num_classes / 3.0)
        
        pred_channels = []
        
        for p in range(passes):
            chunk_ids = eval_pred_ids[p*3 : (p+1)*3]
            
            # Create RGB colors for this pass
            colors = torch.zeros((gs_data["xyz"].shape[0], 3), dtype=torch.float32).cuda()
            for i, pid in enumerate(chunk_ids):
                mask = (gs_data["labels"] == pid)
                colors[mask, i] = 1.0
                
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
            rendered_image = render_out[0]
            
            for i in range(len(chunk_ids)):
                pred_channels.append(rendered_image[i].detach().cpu())
                
            del rasterizer, raster_settings, render_out, rendered_image, colors, mask
            torch.cuda.empty_cache()
                
        # Combine channels and argmax
        if pred_channels:
            stacked = torch.stack(pred_channels, dim=0) # (num_classes, H, W)
            max_vals, max_idx = torch.max(stacked, dim=0)
            
            # Threshold to background
            pred_mask = max_idx.cpu().numpy()
            pred_mask_actual = np.full_like(pred_mask, bg_id, dtype=np.int32)
            
            for i, pid in enumerate(eval_pred_ids):
                valid_pixels = (pred_mask == i) & (max_vals.cpu().numpy() > 0.1)
                pred_mask_actual[valid_pixels] = pid
                
            # Save masks for visual inspection with text labels
            results_dir = os.path.join(args.dataset_dir, args.scene, "results")
            os.makedirs(results_dir, exist_ok=True)
            img_basename = os.path.splitext(img_name)[0]
            
            gt_img = ((gt_mask != bg_id) * 255).astype(np.uint8)
            gt_img = cv2.cvtColor(gt_img, cv2.COLOR_GRAY2BGR)
            
            visual_pred_mask = np.full_like(pred_mask_actual, bg_id, dtype=np.int32)
            for pid in present_pids_in_frame:
                visual_pred_mask[pred_mask_actual == pid] = pid
                
            pred_img = ((visual_pred_mask != bg_id) * 255).astype(np.uint8)
            pred_img = cv2.cvtColor(pred_img, cv2.COLOR_GRAY2BGR)
            
            # Draw text at centroids
            for pid in present_pids_in_frame:
                class_name = pred_label_map[str(pid)]
                
                # GT Text
                ys, xs = np.where(gt_mask == pid)
                if len(ys) > 0:
                    cx, cy = int(np.mean(xs)), int(np.mean(ys))
                    cv2.putText(gt_img, class_name, (cx, cy), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 255), 2)
                    
                # Pred Text
                ys_p, xs_p = np.where(visual_pred_mask == pid)
                if len(ys_p) > 0:
                    cx_p, cy_p = int(np.mean(xs_p)), int(np.mean(ys_p))
                    cv2.putText(pred_img, class_name, (cx_p, cy_p), cv2.FONT_HERSHEY_SIMPLEX, 0.5, (0, 0, 255), 2)
                    
            cv2.imwrite(os.path.join(results_dir, f"gt_mask_{img_basename}.png"), gt_img)
            cv2.imwrite(os.path.join(results_dir, f"pred_mask_{img_basename}.png"), pred_img)
                
            # Calculate IoU for this frame
            for pid in present_pids_in_frame:
                gt_p = (gt_mask == pid)
                pr_p = (pred_mask_actual == pid)
                
                intersection = np.logical_and(gt_p, pr_p).sum()
                union = np.logical_or(gt_p, pr_p).sum()
                
                if union > 0:
                    iou_per_class[pid].append(intersection / union)
                    
    # Final Output
    print("\n--- mIoU Results ---")
    output_lines = ["--- mIoU Results ---"]
    valid_ious = []
    for pid in eval_pred_ids:
        if iou_per_class[pid]:
            avg_iou = np.mean(iou_per_class[pid])
            valid_ious.append(avg_iou)
            msg = f"Class {pid} ({pred_label_map[str(pid)]}): {avg_iou:.4f}"
            print(msg)
            output_lines.append(msg)
        else:
            msg = f"Class {pid} ({pred_label_map[str(pid)]}): No valid union pixels in any frame."
            print(msg)
            output_lines.append(msg)
            
    if valid_ious:
        msg = f"\nFinal mIoU: {np.mean(valid_ious):.4f}"
        print(msg)
        output_lines.append(msg)
    else:
        msg = "\nFinal mIoU: N/A"
        print(msg)
        output_lines.append(msg)
        
    results_dir = os.path.join(args.dataset_dir, args.scene, "results")
    os.makedirs(results_dir, exist_ok=True)
    with open(os.path.join(results_dir, "miou_results.txt"), "w") as f:
        f.write("\n".join(output_lines) + "\n")

if __name__ == "__main__":
    main()
