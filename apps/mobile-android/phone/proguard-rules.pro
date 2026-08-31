# kotlinx.serialization keeps its generated serializers by annotation; R8 needs telling.
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.**
-keepclassmembers class org.positronicbrain.robbie.core.** {
    *** Companion;
}
-keepclasseswithmembers class org.positronicbrain.robbie.core.** {
    kotlinx.serialization.KSerializer serializer(...);
}
