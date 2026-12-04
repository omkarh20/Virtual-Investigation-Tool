import os
import glob
import json
import argparse
import numpy as np
from plyfile import PlyData, PlyElement

def load_ply(path):
    return PlyData.read(path)

def main():
    parser = argparse.ArgumentParser(description="Merge segmented PLYs and resolve label collisions")
    parser.add_argument("--input_dir", type=str, required=True, help="Directory containing .ply and .json files")
    parser.add_argument("--output_file", type=str, default="merged_final.ply", help="Output PLY filename")
    parser.add_argument("--output_json", type=str, default="merged_label_map.json", help="Output JSON filename")
    args = parser.parse_args()

    ply_files = sorted(glob.glob(os.path.join(args.input_dir, "*.ply")))
    
    if not ply_files:
        print(f"No .ply files found in {args.input_dir}")
        return

    merged_data = []
    master_label_map = {}
    current_global_id = 1 # Start IDs from 1

    for ply_path in ply_files:
        base_name = os.path.splitext(os.path.basename(ply_path))[0]
        json_path = os.path.join(args.input_dir, f"{base_name}.json")
        
        # Load local label map
        local_label_map = {}
        if os.path.exists(json_path):
            with open(json_path, 'r') as f:
                local_label_map = json.load(f)
        else:
            # If no JSON exists, assume all labeled points (label > 0) map to the filename
            print(f"Warning: No {json_path} found. Defaulting label mapping to filename '{base_name}'")
            local_label_map = {"1": base_name} # Defaulting 1, but we will dynamically map any found labels

        print(f"Processing {ply_path}...")
        plydata = load_ply(ply_path)
        
        # Extract vertex data
        vertex_data = plydata.elements[0].data
        labels = np.asarray(vertex_data['label'])
        
        # Find unique labels in this PLY
        unique_local_labels = np.unique(labels)
        
        # Map local labels to global labels
        local_to_global = {}
        for local_l in unique_local_labels:
            if local_l <= 0:
                local_to_global[local_l] = -1 # Background/unlabeled stays -1
                continue
            
            # Get the string name for this local label
            # If the user didn't map a specific ID but it exists, default to filename_id
            name = local_label_map.get(str(local_l), f"{base_name}_{local_l}")
            
            global_id = current_global_id
            master_label_map[str(global_id)] = name
            local_to_global[local_l] = global_id
            current_global_id += 1
            
            print(f"  Mapped local ID {local_l} -> Global ID {global_id} ({name})")
            
        # Apply mapping
        new_labels = np.copy(labels)
        for local_l, global_l in local_to_global.items():
            new_labels[labels == local_l] = global_l
            
        # Update vertex data with new labels
        vertex_data['label'] = new_labels
        merged_data.append(vertex_data)

    if not merged_data:
        print("Nothing to merge!")
        return

    # Concatenate all vertex arrays
    print("Concatenating points...")
    merged_vertices = np.concatenate(merged_data)
    
    # Save PLY
    out_ply_path = os.path.join(args.input_dir, args.output_file)
    el = PlyElement.describe(merged_vertices, 'vertex')
    PlyData([el]).write(out_ply_path)
    print(f"Saved merged point cloud to {out_ply_path}")
    
    # Save JSON
    out_json_path = os.path.join(args.input_dir, args.output_json)
    with open(out_json_path, 'w') as f:
        json.dump(master_label_map, f, indent=4)
    print(f"Saved merged label map to {out_json_path}")

    print("\nFinal Label Map:")
    for k, v in master_label_map.items():
        print(f"  {k}: {v}")

if __name__ == "__main__":
    main()
