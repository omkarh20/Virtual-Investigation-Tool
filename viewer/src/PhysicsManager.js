import * as CANNON from 'cannon-es';
import * as THREE from 'three';

export class PhysicsManager {
    constructor() {
        this.world = new CANNON.World({
            // VR specific: Earth gravity (-9.81) feels too fast without tactile feedback.
            // -4.0 gives a cinematic, slightly floaty feel that is perfect for grabbing objects.
            gravity: new CANNON.Vec3(0, -4.0, 0),
        });
        
        // Default material for objects
        this.defaultMaterial = new CANNON.Material('default');
        const defaultContactMaterial = new CANNON.ContactMaterial(this.defaultMaterial, this.defaultMaterial, {
            friction: 0.5,
            restitution: 0.1, // slightly bouncy
        });
        this.world.addContactMaterial(defaultContactMaterial);
        
        this.bodies = new Map(); // id -> CANNON.Body
        this.kinematicBodies = new Set(); // ids of bodies currently being dragged by user
    }

    createBodyFromMesh(id, mesh, isMovable) {
        if (!isMovable) {
            // FIX: Create a hollow room based on the bounding box of the background!
            // This prevents the explosion while keeping objects inside the boundaries.
            mesh.geometry.computeBoundingBox();
            const bbox = mesh.geometry.boundingBox;
            const size = new THREE.Vector3();
            bbox.getSize(size);
            const center = new THREE.Vector3();
            bbox.getCenter(center);
            
            const thickness = 0.5; // thickness of the invisible walls
            const body = new CANNON.Body({ mass: 0, material: this.defaultMaterial }); // static body with friction
            
            // Floor
            body.addShape(new CANNON.Box(new CANNON.Vec3(size.x / 2 + thickness, thickness, size.z / 2 + thickness)), new CANNON.Vec3(center.x, bbox.min.y - thickness, center.z));
            // Ceiling
            body.addShape(new CANNON.Box(new CANNON.Vec3(size.x / 2 + thickness, thickness, size.z / 2 + thickness)), new CANNON.Vec3(center.x, bbox.max.y + thickness, center.z));
            // Left Wall
            body.addShape(new CANNON.Box(new CANNON.Vec3(thickness, size.y / 2, size.z / 2)), new CANNON.Vec3(bbox.min.x - thickness, center.y, center.z));
            // Right Wall
            body.addShape(new CANNON.Box(new CANNON.Vec3(thickness, size.y / 2, size.z / 2)), new CANNON.Vec3(bbox.max.x + thickness, center.y, center.z));
            // Front Wall
            body.addShape(new CANNON.Box(new CANNON.Vec3(size.x / 2, size.y / 2, thickness)), new CANNON.Vec3(center.x, center.y, bbox.min.z - thickness));
            // Back Wall
            body.addShape(new CANNON.Box(new CANNON.Vec3(size.x / 2, size.y / 2, thickness)), new CANNON.Vec3(center.x, center.y, bbox.max.z + thickness));

            // Add detailed trimesh for real floor, table, and desk surface collisions
            const geometry = mesh.geometry;
            if (geometry && geometry.attributes.position && geometry.attributes.position.count > 10) {
                const positionAttr = geometry.attributes.position;
                const vertices = [];
                for (let i = 0; i < positionAttr.count; i++) {
                    vertices.push(positionAttr.getX(i), positionAttr.getY(i), positionAttr.getZ(i));
                }
                
                const indices = [];
                if (geometry.index) {
                    for (let i = 0; i < geometry.index.count; i++) {
                        indices.push(geometry.index.getX(i));
                    }
                } else {
                    for (let i = 0; i < positionAttr.count; i++) {
                        indices.push(i);
                    }
                }
                
                try {
                    const trimeshShape = new CANNON.Trimesh(vertices, indices);
                    // CANNON-ES FIX: Cannon-es defaults Trimesh indices to Int16Array which overflows at 32,767.
                    // Replace with Uint32Array and update tree to support detailed meshes without corruption!
                    trimeshShape.indices = new Uint32Array(indices);
                    trimeshShape.updateNormals();
                    trimeshShape.updateAABB();
                    trimeshShape.updateTree();
                    body.addShape(trimeshShape);
                } catch (e) {
                    console.warn("Could not create Cannon Trimesh for room surface:", e);
                }
            }

            body.position.copy(mesh.position);
            body.quaternion.copy(mesh.quaternion);
            
            // --- ADD VISIBLE BOUNDARY BOX ---
            const isVisible = window.roomMeshVisible || false;
            const roomGeo = new THREE.BoxGeometry(size.x, size.y, size.z);
            const roomMat = new THREE.MeshBasicMaterial({
                color: 0x00ffff,       // Cyan sci-fi color
                transparent: true,
                opacity: 0.05,         // Very faint fill
                side: THREE.BackSide,  // So you see the inside walls
                depthWrite: false,
                visible: isVisible
            });
            const roomMesh = new THREE.Mesh(roomGeo, roomMat);
            roomMesh.name = "roomBoundaryBox";
            roomMesh.userData = { isRoomBoundary: true };
            roomMesh.visible = false; // Hidden by default
            roomMesh.position.copy(center);
            roomMesh.visible = isVisible;
            
            // Add a wireframe for a cool grid-like boundary effect
            const edges = new THREE.EdgesGeometry(roomGeo);
            const edgeMat = new THREE.LineBasicMaterial({ 
                color: 0x00ffff, 
                transparent: true, 
                opacity: 0.3,
                visible: isVisible
            });
            const roomWireframe = new THREE.LineSegments(edges, edgeMat);
            roomWireframe.name = "roomBoundaryWireframe";
            roomWireframe.userData = { isRoomBoundary: true };
            roomMesh.add(roomWireframe);
            
            // Add it to the main mesh so it renders
            mesh.add(roomMesh);
            mesh.userData.roomBoundaryMesh = roomMesh;
            // --------------------------------

            this.world.addBody(body);
            this.bodies.set(id, body);
            return body;
        }

        const geometry = mesh.geometry;
        const positionAttr = geometry.attributes.position;
        const indexAttr = geometry.index;
        
        // OPTIMIZATION: Instead of using a complex ConvexPolyhedron which chokes the 
        // JavaScript CPU thread, we use a simple Bounding Box. This makes physics 
        // 100x faster and buttery smooth in VR.
        geometry.computeBoundingBox();
        const bbox = geometry.boundingBox;
        const size = new THREE.Vector3();
        bbox.getSize(size);
        const hx = Math.max(size.x / 2, 0.01);
        const hy = Math.max(size.y / 2, 0.01);
        const hz = Math.max(size.z / 2, 0.01);
        const shape = new CANNON.Box(new CANNON.Vec3(hx, hy, hz));

        const mass = isMovable ? 1 : 0; // mass 0 makes the object completely static (like the floor)

        const body = new CANNON.Body({
            mass: mass,
            shape: shape,
            material: this.defaultMaterial,
            position: new CANNON.Vec3(mesh.position.x, mesh.position.y, mesh.position.z),
            quaternion: new CANNON.Quaternion(mesh.quaternion.x, mesh.quaternion.y, mesh.quaternion.z, mesh.quaternion.w)
        });

        // CANNON-ES FIX: Cannon-es only supports Sphere-vs-Trimesh (Box-vs-Trimesh is unimplemented).
        // Add corner & center Sphere probes within the bounding box envelope so objects collide
        // and rest solidly on room surfaces (tables, desks, floors) from any orientation!
        if (isMovable) {
            const r = Math.min(hx, hy, hz) * 0.85;
            const ox = Math.max(0, hx - r);
            const oy = Math.max(0, hy - r);
            const oz = Math.max(0, hz - r);

            // Add corner probes
            for (const sx of [-1, 1]) {
                for (const sy of [-1, 1]) {
                    for (const sz of [-1, 1]) {
                        body.addShape(new CANNON.Sphere(r), new CANNON.Vec3(sx * ox, sy * oy, sz * oz));
                    }
                }
            }
            // Add top and bottom face center probes for solid resting on surfaces
            body.addShape(new CANNON.Sphere(r), new CANNON.Vec3(0, -oy, 0));
            body.addShape(new CANNON.Sphere(r), new CANNON.Vec3(0, oy, 0));
            body.addShape(new CANNON.Sphere(r), new CANNON.Vec3(0, 0, 0));

            body.linearDamping = 0.7; // Increased from 0.4 to slow down falls slightly
            body.angularDamping = 0.7;
        }

        this.world.addBody(body);
        this.bodies.set(id, body);
        return body;
    }

    setKinematic(id, kinematic) {
        const body = this.bodies.get(id);
        if (!body) return;
        
        if (kinematic) {
            // Pause physics forces for this object so the user can drag it
            body.type = CANNON.Body.KINEMATIC;
            body.velocity.set(0, 0, 0);
            body.angularVelocity.set(0, 0, 0);
            this.kinematicBodies.add(id);
        } else {
            // Re-enable gravity
            body.type = CANNON.Body.DYNAMIC;
            body.wakeUp();
            this.kinematicBodies.delete(id);
        }
    }

    updateBodyTransform(id, position, quaternion) {
        // Sync user's manual dragging back into the physics engine
        const body = this.bodies.get(id);
        if (!body) return;
        body.position.copy(position);
        body.quaternion.copy(quaternion);
    }

    createCustomColliderBody(id, mesh) {
        this.removeBody(id);
        mesh.geometry.computeBoundingBox();
        const bbox = mesh.geometry.boundingBox;
        const size = new THREE.Vector3();
        bbox.getSize(size);
        const hx = Math.max((size.x * Math.abs(mesh.scale.x)) / 2, 0.02);
        const hy = Math.max((size.y * Math.abs(mesh.scale.y)) / 2, 0.02);
        const hz = Math.max((size.z * Math.abs(mesh.scale.z)) / 2, 0.02);

        const body = new CANNON.Body({
            mass: 0,
            shape: new CANNON.Box(new CANNON.Vec3(hx, hy, hz)),
            material: this.defaultMaterial,
            position: new CANNON.Vec3(mesh.position.x, mesh.position.y, mesh.position.z),
            quaternion: new CANNON.Quaternion(mesh.quaternion.x, mesh.quaternion.y, mesh.quaternion.z, mesh.quaternion.w),
        });
        this.world.addBody(body);
        this.bodies.set(id, body);
        return body;
    }

    syncCustomBody(id, mesh) {
        if (!mesh || !this.bodies.has(id)) return;
        this.createCustomColliderBody(id, mesh);
    }

    removeBody(id) {
        const body = this.bodies.get(id);
        if (body) {
            this.world.removeBody(body);
            this.bodies.delete(id);
            this.kinematicBodies.delete(id);
        }
    }

    resetAll() {
        // Stop all momentum on reset
        for (const body of this.bodies.values()) {
            body.velocity.set(0,0,0);
            body.angularVelocity.set(0,0,0);
        }
    }

    update(deltaTime, hitboxesMap) {
        // Fix Spiral of Death: Cap deltaTime to 50ms max.
        // Step at 1/90 to better sync with VR headset refresh rates (72Hz/90Hz).
        const safeDelta = Math.min(deltaTime, 0.05);
        this.world.step(1/90, safeDelta, 3);

        // Sync physics engine back to the Three.js scene
        for (const [id, body] of this.bodies.entries()) {
            if (this.kinematicBodies.has(id)) continue; // skip objects currently grabbed by user
            
            const hitbox = hitboxesMap.get(id);
            if (!hitbox) continue;

            hitbox.position.copy(body.position);
            hitbox.quaternion.copy(body.quaternion);
        }
    }
}
