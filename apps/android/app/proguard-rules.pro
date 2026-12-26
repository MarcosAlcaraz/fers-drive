# La app no usa reflexión propia ni addJavascriptInterface. Las reglas de las bibliotecas
# (androidx, kotlinx) vienen en sus AAR.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# JNA y el enlace con libsodium: el código nativo busca clases, métodos y campos por su nombre.
-keep class com.sun.jna.** { *; }
-keep class com.goterl.lazysodium.** { *; }
-dontwarn java.awt.**
