// Release builds on Windows are GUI apps: no console window.
#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

use std::rc::Rc;

use slint::{Color, ModelRc, SharedString, VecModel};

slint::include_modules!();

/// HSL (degrees, 0..1, 0..1) -> Slint color. Used to fake cover art for the UI spike.
fn hsl(h: f32, s: f32, l: f32) -> Color {
    let c = (1.0 - (2.0 * l - 1.0).abs()) * s;
    let hp = (h % 360.0) / 60.0;
    let x = c * (1.0 - (hp % 2.0 - 1.0).abs());
    let (r, g, b) = match hp as u32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    let m = l - c / 2.0;
    let to8 = |v: f32| ((v + m) * 255.0).round().clamp(0.0, 255.0) as u8;
    Color::from_rgb_u8(to8(r), to8(g), to8(b))
}

fn fake_albums(n: usize) -> Vec<Album> {
    const ARTISTS: [&str; 6] = ["Daft Punk", "Kavinsky", "Justice", "Air", "M83", "Röyksopp"];
    (0..n)
        .map(|i| {
            let hue = (i as f32 * 37.0) % 360.0;
            Album {
                title: SharedString::from(format!("Album number {}", i + 1)),
                artist: SharedString::from(ARTISTS[i % ARTISTS.len()]),
                c1: hsl(hue, 0.75, 0.55),
                c2: hsl(hue + 50.0, 0.8, 0.28),
            }
        })
        .collect()
}

/// Chunk the flat album list into rows of `cols` cards (the grid is virtualised by ListView).
fn to_rows(albums: &[Album], cols: usize) -> ModelRc<Row> {
    let rows: Vec<Row> = albums
        .chunks(cols.max(1))
        .map(|chunk| Row { items: ModelRc::new(VecModel::from(chunk.to_vec())) })
        .collect();
    ModelRc::new(VecModel::from(rows))
}

fn main() {
    let ui = MainWindow::new().expect("failed to create window");

    // Dev helpers: `--theme <0-9>` picks the start palette, `--static-bg` disables the animation.
    let args: Vec<String> = std::env::args().collect();
    if let Some(i) = args.iter().position(|a| a == "--theme") {
        if let Some(n) = args.get(i + 1).and_then(|v| v.parse::<i32>().ok()) {
            ui.global::<Theme>().set_index(n.clamp(0, 9));
        }
    }
    ui.set_background_animated(!args.iter().any(|a| a == "--static-bg"));
    let albums = Rc::new(fake_albums(240));
    ui.set_rows(to_rows(&albums, 6));

    let weak = ui.as_weak();
    let data = albums.clone();
    ui.on_columns_changed(move |cols| {
        if let Some(ui) = weak.upgrade() {
            ui.set_rows(to_rows(&data, cols as usize));
        }
    });

    ui.run().expect("event loop failed");
}
