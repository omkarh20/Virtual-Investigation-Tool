"""
cli.py — Command-line interface for running the VoteSplat 5-phase pipeline
directly into a custom --output directory without starting the web server.
"""

import argparse
import asyncio
import json
import os
import shutil
import sys
import zipfile

BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

PHASE_ORDER = ["colmap", "dense", "3dgs", "segment", "export"]
PHASE_ALIASES = {
    "1": "colmap", "colmap": "colmap",
    "2": "dense", "dense": "dense",
    "3": "3dgs", "3dgs": "3dgs", "train": "3dgs",
    "4": "segment", "segment": "segment", "segmentation": "segment",
    "5": "export", "export": "export", "vr": "export",
}


def load_phases() -> list[dict]:
    """Lazy-import runners so --help and argument validation stay instant."""
    from runners.colmap_sparse import run_colmap_pipeline
    from runners.colmap_dense import run_colmap_dense
    from runners.train_3dgs import run_3dgs_training
    from runners.run_segmentation import run_segmentation
    from runners.run_vr_export import run_vr_export
    return [
        {"id": 1, "name": "colmap",  "label": "COLMAP",        "runner": run_colmap_pipeline},
        {"id": 2, "name": "dense",   "label": "COLMAP Dense",  "runner": run_colmap_dense, "optional": True},
        {"id": 3, "name": "3dgs",    "label": "3DGS Training", "runner": run_3dgs_training},
        {"id": 4, "name": "segment", "label": "Segmentation",  "runner": run_segmentation},
        {"id": 5, "name": "export",  "label": "VR Export",     "runner": run_vr_export},
    ]


def resolve_phase_id(value: str) -> int:
    key = value.strip().lower()
    if key not in PHASE_ALIASES:
        raise ValueError(f"Unknown phase '{value}'. Choose from: {', '.join(PHASE_ORDER)}")
    return PHASE_ORDER.index(PHASE_ALIASES[key]) + 1


def prepare_output_workspace(input_path: str, output_dir: str, start_id: int, vcam_dir: str | None) -> None:
    """Stage --input (video, zip, folder, or .ply) into output_dir so runners find expected paths."""
    os.makedirs(output_dir, exist_ok=True)
    abs_in = os.path.abspath(input_path)
    abs_out = os.path.abspath(output_dir)

    if abs_in != abs_out:
        if start_id == 1:
            input_stage = os.path.join(abs_out, "input")
            os.makedirs(input_stage, exist_ok=True)
            if os.path.isdir(abs_in):
                dest = os.path.join(input_stage, "images")
                shutil.copytree(abs_in, dest, dirs_exist_ok=True)
            elif abs_in.lower().endswith(".zip"):
                with zipfile.ZipFile(abs_in, "r") as zf:
                    zf.extractall(input_stage)
            else:
                shutil.copy2(abs_in, os.path.join(input_stage, os.path.basename(abs_in)))
        else:
            # Phases 3-5: copy/unpack workspace or single .ply into output_dir
            if os.path.isdir(abs_in):
                shutil.copytree(abs_in, abs_out, dirs_exist_ok=True)
            elif abs_in.lower().endswith(".zip"):
                with zipfile.ZipFile(abs_in, "r") as zf:
                    zf.extractall(abs_out)
            elif abs_in.lower().endswith(".ply"):
                shutil.copy2(abs_in, os.path.join(abs_out, "point_cloud.ply"))
            else:
                shutil.copy2(abs_in, os.path.join(abs_out, os.path.basename(abs_in)))

    if vcam_dir:
        vcam_dest = os.path.join(abs_out, "segmentation", "vcam_input")
        os.makedirs(os.path.dirname(vcam_dest), exist_ok=True)
        if os.path.abspath(vcam_dir) != os.path.abspath(vcam_dest):
            shutil.copytree(vcam_dir, vcam_dest, dirs_exist_ok=True)


async def cli_push(msg: dict) -> None:
    """Print runner progress/log messages cleanly to stdout."""
    mtype = msg.get("type")
    if mtype == "log" and "text" in msg:
        pct = msg.get("progress")
        prefix = f"[{pct:3d}%] " if isinstance(pct, int) else ""
        print(f"{prefix}{msg['text']}", flush=True)


async def run_cli(args: argparse.Namespace) -> int:
    start_id = resolve_phase_id(args.start_phase)
    end_id = resolve_phase_id(args.end_phase) if args.end_phase else 5
    if end_id < start_id:
        print(f"Error: --end-phase ({args.end_phase}) cannot be before --start-phase ({args.start_phase}).", file=sys.stderr)
        return 1

    # Resolve all user paths before chdir(BACKEND_DIR)
    input_abs = os.path.abspath(args.input)
    output_abs = os.path.abspath(args.output)
    vcam_abs = os.path.abspath(args.vcam_dir) if args.vcam_dir else None
    config_abs = os.path.abspath(args.config) if args.config else None

    if not os.path.exists(input_abs):
        print(f"Error: Input path not found: {input_abs}", file=sys.stderr)
        return 1

    # Build config from defaults -> optional JSON -> CLI flags
    config = {
        "frame_rate": args.fps,
        "colmap_matcher": args.matcher,
        "colmap_camera_model": args.camera_model,
        "colmap_quality": args.quality,
        "colmap_use_gpu": not args.no_gpu,
        "colmap_dense_enable": args.dense,
        "gs_iterations": args.iterations,
        "gs_max_resolution": args.max_res,
        "gs_sh_degree": args.sh_degree,
        "gs_white_background": args.white_bg,
        "gs_early_stop": args.early_stop,
        "gs_save_iterations": args.save_iters,
        "gs_check_iterations": "",
        "gs_start_checkpoint": "",
        "seg_custom_objects": args.objects,
        "seg_vote_ratio": args.vote_ratio,
        "seg_mode": "vcam" if vcam_abs else "auto",
        "vr_manual_align": False,
        "vr_mesh_mode": args.mesh_mode,
    }

    if config_abs:
        with open(config_abs, "r") as f:
            config.update(json.load(f))

    prepare_output_workspace(input_abs, output_abs, start_id, vcam_abs)

    # Runners expect CWD to be backend/
    os.chdir(BACKEND_DIR)
    job_id = os.path.basename(output_abs) or "cli_job"
    phases = load_phases()

    for phase in phases:
        pid = phase["id"]
        if pid < start_id or pid > end_id:
            continue
        if phase.get("optional") and not config.get("colmap_dense_enable", False):
            continue

        print(f"\n=== Phase {pid} ({phase['name']}): {phase['label']} ===", flush=True)
        await phase["runner"](job_id, output_abs, config, cli_push)

    print(f"\nDone! Outputs written to: {output_abs}", flush=True)
    return 0


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="VoteSplat CLI — Run 3DGS reconstruction, segmentation, and VR export without the web server."
    )
    p.add_argument("-i", "--input", required=True, help="Input video, .zip archive, image/workspace folder, or .ply file.")
    p.add_argument("-o", "--output", required=True, help="Output directory for all generated files.")
    p.add_argument("--start-phase", default="colmap", help="Starting phase: colmap, dense, 3dgs, segment, export (default: colmap).")
    p.add_argument("--end-phase", default=None, help="Optional ending phase: colmap, dense, 3dgs, segment, export.")
    p.add_argument("--config", default=None, help="Optional JSON file with pipeline config overrides.")

    # Phase 1-2: COLMAP
    p.add_argument("--fps", default="2", help="Video frame extraction rate: 1, 2, 5, or all (default: 2).")
    p.add_argument("--matcher", default="exhaustive", choices=["exhaustive", "sequential", "spatial"])
    p.add_argument("--camera-model", default="OPENCV", choices=["OPENCV", "PINHOLE", "SIMPLE_RADIAL"])
    p.add_argument("--quality", default="medium", choices=["low", "medium", "high"])
    p.add_argument("--no-gpu", action="store_true", help="Disable GPU for COLMAP.")
    p.add_argument("--dense", action="store_true", help="Enable optional COLMAP dense reconstruction.")

    # Phase 3: 3DGS
    p.add_argument("--iterations", type=int, default=30000, help="3DGS training iterations (default: 30000).")
    p.add_argument("--max-res", type=int, default=2048, help="Max image resolution for 3DGS (default: 2048, 0=uncapped).")
    p.add_argument("--sh-degree", type=int, default=3, choices=[0, 1, 2, 3], help="Spherical harmonics degree (default: 3).")
    p.add_argument("--white-bg", action="store_true", help="Use white background in 3DGS.")
    p.add_argument("--early-stop", action="store_true", help="Stop 3DGS training when EMA loss stabilizes.")
    p.add_argument("--save-iters", default="", help="Comma-separated save iterations (e.g. '7000,30000').")

    # Phase 4: Segmentation
    p.add_argument("--objects", default="", help="Comma-separated object prompts (leave blank for auto-discovery).")
    p.add_argument("--vote-ratio", type=float, default=0.45, help="Multi-view vote ratio threshold (default: 0.45).")
    p.add_argument("--vcam-dir", default=None, help="Optional folder of pre-rendered virtual camera images/poses for vcam mode.")

    # Phase 5: Export
    p.add_argument("--mesh-mode", default="poisson", choices=["poisson", "hull"], help="Collision mesh type (default: poisson).")
    return p


if __name__ == "__main__":
    parser = build_parser()
    parsed = parser.parse_args()
    raise SystemExit(asyncio.run(run_cli(parsed)))
