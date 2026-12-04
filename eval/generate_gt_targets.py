import os
import glob
import json
import argparse
import cv2
import numpy as np

def generate_colors(num_colors):
    np.random.seed(42)
    return [tuple(map(int, color)) for color in np.random.randint(50, 255, size=(num_colors, 3))]

def draw_text_with_outline(img, text, position, font_scale=0.8, thickness=2):
    x, y = position
    # Outline
    cv2.putText(img, text, (x, y), cv2.FONT_HERSHEY_SIMPLEX, font_scale, (0, 0, 0), thickness + 2, cv2.LINE_AA)
    # Text
    cv2.putText(img, text, (x, y), cv2.FONT_HERSHEY_SIMPLEX, font_scale, (255, 255, 255), thickness, cv2.LINE_AA)

def main():
    parser = argparse.ArgumentParser(description="Generate GT target visualizations for LERF scenes")
    parser.add_argument("--dataset_dir", type=str, required=True, help="Base dataset directory (e.g., /path/to/lerf_ovs)")
    parser.add_argument("--scene", type=str, required=True, help="Scene name (e.g., figurines)")
    args = parser.parse_args()

    scene_label_dir = os.path.join(args.dataset_dir, "label", args.scene)
    if not os.path.exists(scene_label_dir):
        print(f"Error: Label directory {scene_label_dir} does not exist.")
        return

    out_dir = os.path.join(args.dataset_dir, args.scene, "reference_masks")
    os.makedirs(out_dir, exist_ok=True)

    json_files = sorted(glob.glob(os.path.join(scene_label_dir, "*.json")))
    if not json_files:
        print(f"No json files found in {scene_label_dir}")
        return

    # Collect all unique categories to assign consistent colors
    categories = set()
    for jpath in json_files:
        with open(jpath, 'r') as f:
            data = json.load(f)
        for obj in data.get("objects", []):
            categories.add(obj["category"])
    
    cat_list = sorted(list(categories))
    colors = generate_colors(len(cat_list))
    cat_to_color = {cat: colors[i] for i, cat in enumerate(cat_list)}

    print(f"Found {len(json_files)} frames. Generating references...")

    for jpath in json_files:
        with open(jpath, 'r') as f:
            data = json.load(f)

        img_name = data["info"]["name"]
        width, height = data["info"]["width"], data["info"]["height"]
        
        # Create a black image
        img = np.zeros((height, width, 3), dtype=np.uint8)

        text_placements = []

        for obj in data.get("objects", []):
            cat = obj["category"]
            poly = np.array(obj["segmentation"], dtype=np.int32)
            color = cat_to_color[cat]

            # Fill polygon with color
            cv2.fillPoly(img, [poly], color)

            # Find centroid for text placement
            M = cv2.moments(poly)
            if M["m00"] != 0:
                cx = int(M["m10"] / M["m00"])
                cy = int(M["m01"] / M["m00"])
            else:
                cx, cy = poly[0][0], poly[0][1]
            
            text_placements.append((cat, (cx, cy)))

        # Draw texts after polygons so they are on top
        for cat, (cx, cy) in text_placements:
            # Shift centroid slightly to center text
            text_size = cv2.getTextSize(cat, cv2.FONT_HERSHEY_SIMPLEX, 0.8, 2)[0]
            adj_x = cx - text_size[0] // 2
            adj_y = cy + text_size[1] // 2
            draw_text_with_outline(img, cat, (adj_x, adj_y))

        base_name = os.path.splitext(img_name)[0]
        out_path = os.path.join(out_dir, f"target_{base_name}.png")
        cv2.imwrite(out_path, img)
        print(f"Saved {out_path}")

    print(f"Done! Check out {out_dir} for your target references.")

if __name__ == "__main__":
    main()
