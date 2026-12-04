# VoteSplat — Evaluation Guide (`eval/`)

Self-contained scripts for evaluating 3D open-vocabulary semantic segmentation on **LERF-OVS** and **3D-OVS** benchmarks.

---

## Contents

| Script | Purpose |
|--------|---------|
| `evaluate_lerf_ovs_official.py` | Official LERF-OVS benchmark evaluator (Class-Macro mIoU, Query-Pooled mIoU, mAcc@0.25, mAcc@0.50) |
| `evaluate_lerf_ovs_annotation_aware.py` | Annotation-aware sensitivity analysis across LERF-OVS scenes (Protocols A/B/C) |
| `evaluate_miou_3dovs.py` | 3D-OVS benchmark evaluator (renders predicted semantic masks & computes per-class mIoU against GT masks) |
| `validate_bed_render.py` | Shared 3DGS rasterizer, camera loader, and overlay visualization utilities for `evaluate_miou_3dovs.py` |
| `generate_gt_targets.py` | Generates visual GT mask reference images (`reference_masks/`) for manual/VCam labeling |
| `smart_merge_plys.py` | Merges multiple per-object `.ply` + `.json` exports into a single `merged_final.ply` + `merged_label_map.json` |

---

## 1. Prerequisites

Run inside your VoteSplat `vtool` Python environment (requires `torch`, `diff_gaussian_rasterization`, `plyfile`, `opencv-python`, `numpy`, `Pillow`):

```bash
conda activate vtool
```

---

## 2. LERF-OVS Evaluation

### A. Generate Ground-Truth Reference List (Optional, for VCam Labeling)
```bash
python eval/generate_gt_targets.py --dataset_dir /path/to/lerf_ovs --scene ramen
```
Creates `lerf_ovs/<scene>/reference_masks/` showing each GT mask and its exact label name.

### B. Merge Multiple Per-Object VCam Exports (If Applicable)
If you exported individual objects via Virtual Camera mode into one folder:
```bash
python eval/smart_merge_plys.py --input_dir /path/to/exports_folder
```
Produces `merged_final.ply` and `merged_label_map.json`.

### C. Run Official LERF-OVS Benchmark
```bash
python eval/evaluate_lerf_ovs_official.py --help
```
Pass your segmented `.ply`, `label_map.json`, `cameras.json`, and LERF-OVS dataset directory/scene to compute **Class-Macro mIoU**, **Query-Pooled mIoU**, **mAcc@0.25**, and **mAcc@0.50**.

### D. Annotation-Aware Diagnostic (Optional)
```bash
python eval/evaluate_lerf_ovs_annotation_aware.py
```
*(Update `SCENE_CONFIGS` inside the script if your local PLY/label-map paths differ.)*

---

## 3. 3D-OVS Evaluation

```bash
python eval/evaluate_miou_3dovs.py --help
```
Evaluates a segmented `.ply` + `label_map.json` + `cameras.json` against 3D-OVS ground-truth masks, reporting per-class IoU, mean mIoU, and saving debug overlays under `eval/3dovs_results/`.

