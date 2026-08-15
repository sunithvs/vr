import * as THREE from 'three';

/**
 * A small readout parked low in the field of view.
 *
 * Deliberately tiny and deliberately low: a heads-up panel locked to the head is
 * exactly the kind of static near-field element that fights the motion cues the
 * vignette is trying to manage. It sits below the natural sightline so it is
 * there when you look for it and out of the way when you don't.
 *
 * Redrawn at 8 Hz. Canvas uploads are not free and nobody is reading a speed
 * value at 90 fps.
 */

const WIDTH = 512;
const HEIGHT = 128;

export class Hud {
  constructor(camera) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = WIDTH;
    this.canvas.height = HEIGHT;
    this.ctx = this.canvas.getContext('2d');

    this.texture = new THREE.CanvasTexture(this.canvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;

    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(0.44, 0.11),
      new THREE.MeshBasicMaterial({
        map: this.texture,
        transparent: true,
        // Depth-tested on purpose. The panel sits 0.85 m out and your hands
        // pass in front of it constantly; without this the readout draws
        // straight through the glove and the hand looks transparent.
        depthTest: true,
        depthWrite: false,
        opacity: 0.8,
        toneMapped: false,
      })
    );
    this.mesh.position.set(0, -0.3, -0.85);
    this.mesh.renderOrder = 950;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    camera.add(this.mesh);

    this.timer = 0;
    this.state = { speed: 0, altitude: 0, webs: 0, best: 0 };
  }

  setVisible(visible) {
    this.mesh.visible = visible;
  }

  update(dt, state) {
    this.state = state;
    this.timer -= dt;
    if (this.timer > 0) return;
    this.timer = 1 / 8;
    this.draw();
  }

  draw() {
    const ctx = this.ctx;
    const { speed, altitude, webs, best } = this.state;

    ctx.clearRect(0, 0, WIDTH, HEIGHT);
    ctx.fillStyle = 'rgba(6, 10, 20, 0.55)';
    ctx.beginPath();
    ctx.roundRect(4, 4, WIDTH - 8, HEIGHT - 8, 22);
    ctx.fill();

    ctx.textBaseline = 'middle';

    const cell = (x, value, label, color) => {
      ctx.textAlign = 'center';
      ctx.fillStyle = color;
      ctx.font = '600 46px -apple-system, system-ui, sans-serif';
      ctx.fillText(value, x, 50);
      ctx.fillStyle = 'rgba(190, 210, 240, 0.7)';
      ctx.font = '500 19px -apple-system, system-ui, sans-serif';
      ctx.fillText(label, x, 92);
    };

    cell(96, `${Math.round(speed)}`, 'M/S', speed > 40 ? '#ffd166' : '#eaf2ff');
    cell(256, `${Math.round(altitude)}`, 'ALTITUDE', '#eaf2ff');
    cell(416, webs ? '●'.repeat(webs) : '—', 'WEBS', webs ? '#64d2ff' : 'rgba(190,210,240,0.5)');

    if (best) {
      ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(190, 210, 240, 0.45)';
      ctx.font = '500 17px -apple-system, system-ui, sans-serif';
      ctx.fillText(`top ${Math.round(best)}`, WIDTH - 22, 18);
    }

    this.texture.needsUpdate = true;
  }
}
