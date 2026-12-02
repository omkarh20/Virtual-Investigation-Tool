import { SplatMesh } from '@sparkjsdev/spark';
try {
    const mesh = new SplatMesh({ url: 'test.ply', fileType: 'ply' });
    console.log("Success");
} catch (e) {
    console.error("Error:", e);
}
