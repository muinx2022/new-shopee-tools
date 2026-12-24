$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Drawing

$repoRoot = Split-Path -Parent $PSScriptRoot
$assetsDir = Join-Path $repoRoot 'assets'
if (-not (Test-Path $assetsDir)) {
    New-Item -ItemType Directory -Force -Path $assetsDir | Out-Null
}

function New-RoundedRectPath {
    param(
        [float]$X,
        [float]$Y,
        [float]$Width,
        [float]$Height,
        [float]$Radius
    )
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $Radius * 2.0
    if ($d -gt $Width) { $d = $Width }
    if ($d -gt $Height) { $d = $Height }
    $path.AddArc($X, $Y, $d, $d, 180, 90)
    $path.AddArc($X + $Width - $d, $Y, $d, $d, 270, 90)
    $path.AddArc($X + $Width - $d, $Y + $Height - $d, $d, $d, 0, 90)
    $path.AddArc($X, $Y + $Height - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-IconFrame {
    param([int]$Size)

    $bmp = New-Object System.Drawing.Bitmap($Size, $Size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
        $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
        $g.Clear([System.Drawing.Color]::Transparent)

        $scale = $Size / 256.0
        $g.ScaleTransform($scale, $scale)

        # Back layered card (subtle cyan multi-profile depth accent)
        $backPath = New-RoundedRectPath -X 30 -Y 10 -Width 208 -Height 208 -Radius 46
        $backBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            (New-Object System.Drawing.PointF(30, 10)),
            (New-Object System.Drawing.PointF(238, 218)),
            [System.Drawing.Color]::FromArgb(210, 6, 182, 212),
            [System.Drawing.Color]::FromArgb(180, 2, 132, 199)
        )
        $g.FillPath($backBrush, $backPath)
        $backBrush.Dispose()
        $backPath.Dispose()

        # Main squircle dark-slate/navy background (#0F172A -> #1E293B)
        $bgPath = New-RoundedRectPath -X 14 -Y 24 -Width 216 -Height 216 -Radius 48
        $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            (New-Object System.Drawing.PointF(14, 24)),
            (New-Object System.Drawing.PointF(230, 240)),
            [System.Drawing.Color]::FromArgb(255, 15, 23, 42),
            [System.Drawing.Color]::FromArgb(255, 30, 41, 59)
        )
        $g.FillPath($bgBrush, $bgPath)

        # Clip inner browser chrome to main squircle
        $savedClip = $g.Clip
        $g.SetClip($bgPath)

        # Vibrant Shopee-orange top browser header (#EE4D2D -> #FF7337)
        $barBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            (New-Object System.Drawing.PointF(14, 24)),
            (New-Object System.Drawing.PointF(230, 86)),
            [System.Drawing.Color]::FromArgb(255, 238, 77, 45),
            [System.Drawing.Color]::FromArgb(255, 255, 115, 55)
        )
        $g.FillRectangle($barBrush, 14, 24, 216, 60)
        $barBrush.Dispose()

        # Subtle highlight divider below header
        $divPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(110, 255, 255, 255), 3)
        $g.DrawLine($divPen, 14, 84, 230, 84)
        $divPen.Dispose()

        # 3 crisp browser window dots on left of orange header
        $dotBrush1 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(245, 254, 243, 199))
        $dotBrush2 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(245, 255, 255, 255))
        $dotBrush3 = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(230, 34, 211, 238))
        $g.FillEllipse($dotBrush1, 36, 48, 16, 16)
        $g.FillEllipse($dotBrush2, 60, 48, 16, 16)
        $g.FillEllipse($dotBrush3, 84, 48, 16, 16)
        $dotBrush1.Dispose()
        $dotBrush2.Dispose()
        $dotBrush3.Dispose()

        # Subtle tab pill on right side of header
        if ($Size -ge 32) {
            $pillPath = New-RoundedRectPath -X 118 -Y 44 -Width 86 -Height 24 -Radius 12
            $pillBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(70, 15, 23, 42))
            $g.FillPath($pillBrush, $pillPath)
            $pillBrush.Dispose()
            $pillPath.Dispose()
        }

        # Soft radial glow behind the "S" glyph
        $glowPath = New-Object System.Drawing.Drawing2D.GraphicsPath
        $glowPath.AddEllipse(48, 92, 148, 132)
        $glowBrush = New-Object System.Drawing.Drawing2D.PathGradientBrush($glowPath)
        $glowBrush.CenterColor = [System.Drawing.Color]::FromArgb(55, 34, 211, 238)
        $glowBrush.SurroundColors = @([System.Drawing.Color]::FromArgb(0, 34, 211, 238))
        $g.FillPath($glowBrush, $glowPath)
        $glowBrush.Dispose()
        $glowPath.Dispose()

        # Bold stylized white "S" glyph centered in lower viewport area
        $font = New-Object System.Drawing.Font('Segoe UI', 108, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
        $sf = New-Object System.Drawing.StringFormat
        $sf.Alignment = [System.Drawing.StringAlignment]::Center
        $sf.LineAlignment = [System.Drawing.StringAlignment]::Center
        $textRect = New-Object System.Drawing.RectangleF(14, 84, 216, 152)

        # Subtle drop shadow
        $shadowRect = New-Object System.Drawing.RectangleF(14, 90, 216, 152)
        $shadowBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(120, 2, 6, 23))
        $g.DrawString('S', $font, $shadowBrush, $shadowRect, $sf)
        $shadowBrush.Dispose()

        # Main crisp white "S"
        $textBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
        $g.DrawString('S', $font, $textBrush, $textRect, $sf)
        $textBrush.Dispose()
        $font.Dispose()
        $sf.Dispose()

        $g.Clip = $savedClip

        # Crisp thin squircle border (#334155)
        $borderWidth = if ($Size -le 24) { 10 } else { 5 }
        $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 51, 65, 85), $borderWidth)
        $g.DrawPath($borderPen, $bgPath)
        $borderPen.Dispose()
        $bgBrush.Dispose()
        $bgPath.Dispose()

        # Distinct cyan multi-profile corner badge dot (bottom-right)
        $ringBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 15, 23, 42))
        $g.FillEllipse($ringBrush, 180, 178, 66, 66)
        $ringBrush.Dispose()

        $badgeBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
            (New-Object System.Drawing.PointF(188, 186)),
            (New-Object System.Drawing.PointF(238, 236)),
            [System.Drawing.Color]::FromArgb(255, 34, 211, 238),
            [System.Drawing.Color]::FromArgb(255, 6, 182, 212)
        )
        $g.FillEllipse($badgeBrush, 188, 186, 50, 50)
        $badgeBrush.Dispose()

        # Small stacked window accent inside cyan badge (for >= 32px)
        if ($Size -ge 32) {
            $miniPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 15, 23, 42), 4.5)
            $g.DrawRectangle($miniPen, 206, 199, 18, 18)
            $fillMini = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)
            $g.FillRectangle($fillMini, 200, 205, 18, 18)
            $g.DrawRectangle($miniPen, 200, 205, 18, 18)
            $fillMini.Dispose()
            $miniPen.Dispose()
        }
    }
    finally {
        $g.Dispose()
    }
    return $bmp
}

function Convert-BitmapToPngBytes {
    param([System.Drawing.Bitmap]$Bitmap)
    $ms = New-Object System.IO.MemoryStream
    try {
        $Bitmap.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        [byte[]]$arr = $ms.ToArray()
        return ,$arr
    }
    finally {
        $ms.Dispose()
    }
}

$sizes = @(256, 64, 48, 32, 16)
$pngFrames = New-Object System.Collections.Generic.List[object]

$pngOut = Join-Path $assetsDir 'new-shopee-tools.png'
$icoOut = Join-Path $assetsDir 'new-shopee-tools.ico'

foreach ($sz in $sizes) {
    $bmp = Render-IconFrame -Size $sz
    try {
        if ($sz -eq 256) {
            $bmp.Save($pngOut, [System.Drawing.Imaging.ImageFormat]::Png)
        }
        [byte[]]$bytes = Convert-BitmapToPngBytes -Bitmap $bmp
        if ($bytes.Length -lt 100) {
            throw ("Unexpectedly small PNG frame ({0} bytes) for size {1}" -f $bytes.Length, $sz)
        }
        $pngFrames.Add([PSCustomObject]@{ Size = $sz; Bytes = $bytes })
    }
    finally {
        $bmp.Dispose()
    }
}

# Build multi-size Windows ICO embedding PNG frames
$fs = [System.IO.File]::Create($icoOut)
$bw = New-Object System.IO.BinaryWriter($fs)
try {
    # ICONDIR header (6 bytes)
    $bw.Write([UInt16]0)                   # idReserved
    $bw.Write([UInt16]1)                   # idType = 1 (icon)
    $bw.Write([UInt16]$pngFrames.Count)    # idCount

    $offset = 6 + (16 * $pngFrames.Count)
    foreach ($frame in $pngFrames) {
        [byte[]]$data = $frame.Bytes
        $dim = if ($frame.Size -ge 256) { [byte]0 } else { [byte]$frame.Size }
        $bw.Write($dim)                            # bWidth
        $bw.Write($dim)                            # bHeight
        $bw.Write([byte]0)                         # bColorCount
        $bw.Write([byte]0)                         # bReserved
        $bw.Write([UInt16]1)                       # wPlanes
        $bw.Write([UInt16]32)                      # wBitCount
        $bw.Write([UInt32]$data.Length)            # dwBytesInRes
        $bw.Write([UInt32]$offset)                 # dwImageOffset
        $offset += $data.Length
    }

    foreach ($frame in $pngFrames) {
        [byte[]]$data = $frame.Bytes
        $bw.Write($data, 0, $data.Length)
    }
}
finally {
    $bw.Dispose()
    $fs.Dispose()
}

$pngInfo = Get-Item $pngOut
$icoInfo = Get-Item $icoOut
Write-Output ("Generated PNG: {0} ({1} bytes)" -f $pngInfo.FullName, $pngInfo.Length)
Write-Output ("Generated ICO: {0} ({1} bytes, {2} frames)" -f $icoInfo.FullName, $icoInfo.Length, $pngFrames.Count)
