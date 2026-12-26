#!/usr/bin/env -S gjs -m
// Renders assets/icon.svg to the PNG sizes webOS and Homebrew Channel need.
// Usage: gjs -m tools/render-icons.js   (needs librsvg typelib, present on GNOME desktops)
import Rsvg from 'gi://Rsvg?version=2.0';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import cairo from 'cairo';

const root = GLib.path_get_dirname(GLib.path_get_dirname(
    GLib.filename_from_uri(import.meta.url)[0]));
const src = GLib.build_filenamev([root, 'assets', 'icon.svg']);
const handle = Rsvg.Handle.new_from_file(src);

const targets = [
    ['app/icon.png', 80],
    ['app/largeIcon.png', 130],
    ['assets/icon-256.png', 256],
];

for (const [rel, size] of targets) {
    const surface = new cairo.ImageSurface(cairo.Format.ARGB32, size, size);
    const cr = new cairo.Context(surface);
    const rect = new Rsvg.Rectangle({ x: 0, y: 0, width: size, height: size });
    handle.render_document(cr, rect);
    const out = GLib.build_filenamev([root, rel]);
    surface.writeToPNG(out);
    print(`${rel} ${size}x${size}`);
}
void Gio;
